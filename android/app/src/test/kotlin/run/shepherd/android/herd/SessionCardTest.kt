package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonElement
import run.shepherd.android.R
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ClaudeShipSignal
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionActivitySignal
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson

/** The card cases of `IOSSessionListPresentationTests.swift`. */
class SessionCardTest {
    private val pr = git(checks = ChecksState.pending).copy(number = 189, url = "https://example.com/pull/189")
    private val planning = session().copy(planPhase = Session.PlanPhase.planning)

    private fun card(session: Session, data: HerdData = HerdData()) =
        SessionCard.of(session, data, showCli = false, now = NOW)

    private fun badges(session: Session, data: HerdData = HerdData()) = card(session, data).badges.map { it.id }

    private fun activity(summary: String? = null, times: List<Long> = emptyList(), errors: List<Long> = emptyList()) =
        SessionActivitySignal(NOW, summary, times, errors)

    private fun gate(decision: PlanDecision, blocks: String = "[]") =
        PlanGate(
            sessionId = "s1",
            planHash = "h",
            decision = decision,
            summary = "",
            body = "",
            findings = emptyList(),
            round = 1,
            cap = 3,
            approved = decision == PlanDecision.approved,
            plan = "",
            updatedAt = 0,
            blocks = ShepherdJson.decodeFromString<List<JsonElement?>>(blocks),
        )

    private fun plan(session: Session, gate: PlanGate?, reviewing: Boolean = false) =
        PlanGateChip.badge(session, gate, reviewing)?.text

    @Test
    fun `a plan review is not the critic's`() {
        val waiting = planning.copy(autopilotPaused = true)
        val before = card(waiting)
        val during = card(waiting, HerdData(planReviewRunning = mapOf("s1" to Reviewer())))
        assertEquals(before.progress, during.progress)
        val ids = during.badges.map { it.id }
        assertTrue("needs-you" in ids && "plan" in ids && "critic" !in ids, "$ids")
        assertTrue("critic" in badges(planning, HerdData(criticRunning = setOf("s1"))))
    }

    @Test
    fun `badges appear in the iPhone's order`() {
        val row = session().copy(research = true, autopilotPaused = true)
        val quota =
            BlockReason(BlockReason.Shape.quota, emptyList(), emptyList(), quotaKind = BlockReason.QuotaKind.review)
        val data = HerdData(git = mapOf("s1" to pr), blocks = mapOf("s1" to quota))
        assertEquals(listOf("research", "pr", "quota", "needs-you", "answer"), badges(row, data))
        val merged = card(row, HerdData(git = mapOf("s1" to pr.copy(state = PrState.merged))))
        assertEquals(StepperTerminal.Merged, merged.progress.info.terminal)
        assertEquals(words(R.string.activity_merged), merged.statusWords)
    }

    @Test
    fun `Claude Ship follows the pull request and turns amber while approval waits`() {
        val green = pr.copy(checks = ChecksState.success)
        fun card(signal: ClaudeShipSignal?, state: PrState = PrState.`open`) =
            card(session(), HerdData(git = mapOf("s1" to green.copy(state = state, claudeShip = signal))))
        assertEquals(listOf("pr"), card(null).badges.map { it.id }, "older servers omit the signal")
        val watching = card(ClaudeShipSignal(stewardWatching = true, codeReview = ChecksState.failure)).badges
        assertEquals(listOf("pr", "claude-ship"), watching.map { it.id })
        assertEquals(words(R.string.claude_ship_badge) to Tint.Muted, watching[1].text to watching[1].tint)
        assertEquals(words(R.string.activity_ci_success), watching[0].markers.first().text, "CI stays green")
        for (approvals in listOf(ChecksState.failure, ChecksState.pending)) {
            val waiting = card(ClaudeShipSignal(stewardWatching = false, approvals = approvals)).badges[1]
            assertEquals(words(R.string.claude_ship_badge_waiting) to Tint.Amber, waiting.text to waiting.tint)
        }
        assertEquals(listOf("pr"), card(ClaudeShipSignal(true), PrState.merged).badges.map { it.id })
    }

    @Test
    fun `a plain session stays plain`() {
        val plain = card(session())
        assertTrue(plain.badges.isEmpty())
        assertNull(plain.summary)
        assertEquals(listOf<Words>(Words.Plain("TASK-s1")), plain.metadata)
        assertEquals(5, plain.progress.segments.size)
    }

    @Test
    fun `unanswered questions in a plan ask for an answer`() {
        val form = """[null,{"type":"rich-text","id":"t"},{"type":"question-form","id":"f","questions":[{"id":"q"}]}]"""
        val open = gate(PlanDecision.approved, form)
        assertEquals(listOf("plan", "answer"), badges(planning, HerdData(planGates = mapOf("s1" to open))))
        val answered = open.copy(answeredQuestionKeys = listOf("f q"))
        assertEquals(listOf("plan"), badges(planning, HerdData(planGates = mapOf("s1" to answered))))
        val executing = planning.copy(planPhase = Session.PlanPhase.executing)
        assertEquals(emptyList(), badges(executing, HerdData(planGates = mapOf("s1" to open))))
    }

    @Test
    fun `a yes-no prompt asks for an answer`() {
        val prompt = BlockReason(BlockReason.Shape.yesMinusNo, emptyList(), emptyList())
        assertEquals(listOf("answer"), badges(session(), HerdData(blocks = mapOf("s1" to prompt))))
    }

    @Test
    fun `the plan badge follows the gate`() {
        assertNull(plan(session(), null))
        assertNull(plan(planning.copy(planPhase = Session.PlanPhase.executing), gate(PlanDecision.approved)))
        assertEquals(words(R.string.plangate_planning), plan(planning, null))
        assertEquals(words(R.string.plangate_reviewing), plan(planning, gate(PlanDecision.approved), reviewing = true))
        assertEquals(words(R.string.plangate_changes, 1, 3), plan(planning, gate(PlanDecision.changes_requested)))
        assertEquals(words(R.string.plangate_ready), plan(planning, gate(PlanDecision.approved)))
        assertEquals(words(R.string.plangate_error), plan(planning, gate(PlanDecision.error)))
    }

    @Test
    fun `plan rework ends with a dismissal or a stalled last round`() {
        val changes = gate(PlanDecision.changes_requested)
        assertTrue(PlanGateChip.rework(planning, changes, NOW))
        assertEquals(false, PlanGateChip.rework(planning, changes.copy(dismissed = true), NOW))
        assertEquals(false, PlanGateChip.rework(planning, changes.copy(round = 3), NOW))
        val last = changes.copy(round = 3, finalRoundPending = true, updatedAt = NOW - 900_000)
        assertTrue(PlanGateChip.rework(planning, last, NOW))
        assertEquals(false, PlanGateChip.rework(planning, last, NOW + 1))
        assertEquals(false, PlanGateChip.rework(session(), changes, NOW))
    }

    @Test
    fun `a goal shows while held in planning and while active`() {
        val held = planning.copy(goalCondition = "tests pass", goalState = Session.GoalState.held)
        assertEquals(listOf("plan", "goal"), badges(held))
        assertEquals(listOf("goal"), badges(session().copy(goalCondition = "x", goalState = Session.GoalState.active)))
        assertEquals(emptyList(), badges(held.copy(planPhase = Session.PlanPhase.executing)))
        assertEquals(listOf("plan"), badges(held.copy(goalState = Session.GoalState.unknown_default_open_api)))
        assertEquals(listOf("plan"), badges(held.copy(goalCondition = "  ")))
    }

    @Test
    fun `a finished recap replaces the activity line`() {
        val recap = Recap("s1", RecapState.ready, "Ready for review", "", emptyList(), NOW)
        val data = HerdData(activity = mapOf("s1" to activity("Reading files")), recaps = mapOf("s1" to recap))
        assertEquals("Ready for review", card(session(), data).summary)
        val generating = recap.copy(state = RecapState.generating)
        assertEquals("Reading files", card(session(), data.copy(recaps = mapOf("s1" to generating))).summary)
    }

    @Test
    fun `the metadata prefers what the agent really runs`() {
        val row = session().copy(model = "sonnet", runtimeModel = "claude-opus-5-5", effort = "high")
        val desig = Words.Plain("TASK-s1")
        assertEquals(listOf(desig, Words.Plain("Opus 5.5"), words(R.string.effort_label_high)), card(row).metadata)
        val live = activity().copy(runtimeModel = "claude-sonnet-5-5-20260101", runtimeEffort = "low")
        assertEquals(
            listOf(desig, Words.Plain("Sonnet 5.5"), words(R.string.effort_label_low)),
            card(row, HerdData(activity = mapOf("s1" to live))).metadata,
        )
        assertEquals(
            listOf<Words>(desig, Words.Plain("sonnet")),
            card(row.copy(runtimeModel = null, effort = null)).metadata,
        )
    }

    @Test
    fun `the fuse shows only while the agent works`() {
        val blocked = session(status = SessionStatus.blocked)
        val data = HerdData(activity = mapOf("s1" to activity("Read", listOf(NOW), listOf(NOW))))
        for (idle in listOf(card(blocked, data), card(session(status = SessionStatus.idle), data))) {
            assertNull(idle.fuse)
            assertNull(idle.recency)
        }
        val working = card(blocked, data.copy(workingBlocked = mapOf("s1" to true)))
        assertEquals(FuseInput(NOW, listOf(NOW), listOf(NOW)), working.fuse)
        assertEquals(SessionStatus.running, working.status)
    }

    @Test
    fun `a screen reader hears how recent the activity is`() {
        val running = session(status = SessionStatus.running)
        val data = HerdData(activity = mapOf("s1" to activity()))
        val later = SessionCard.of(running, data, showCli = false, now = NOW + 125_000)
        assertEquals(words(R.string.activity_active, "2m"), later.recency)
        assertEquals(card(running, data).fuse, later.fuse, "time alone doesn't change it")
        val silent = HerdData(activity = mapOf("s1" to activity().copy(lastActivityTs = 0)))
        for (starting in listOf(card(running), card(running, silent))) {
            assertEquals(FuseInput(), starting.fuse)
            assertEquals(words(R.string.activity_starting), starting.recency)
        }
    }

    @Test
    fun `the age changes its unit after an hour and a day`() {
        assertEquals("00:00", SessionCard.elapsed(NOW + 1_000, NOW))
        assertEquals("00:59", SessionCard.elapsed(NOW - 59_000, NOW))
        assertEquals("1h 00m", SessionCard.elapsed(NOW - 3_600_000, NOW))
        assertEquals("1d 00h", SessionCard.elapsed(NOW - 86_400_000, NOW))
    }

    @Test
    fun `an unknown status has a name`() {
        val card = card(session(status = SessionStatus.unknown_default_open_api))
        assertEquals(words(R.string.android_unknown), card.statusWords)
    }
}
