package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.Session.PlanPhase
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.PlanGateChip.Chip
import run.shepherd.android.plan.FORM_ID
import run.shepherd.android.plan.FORM_KEYS
import run.shepherd.android.plan.STALLED
import run.shepherd.android.plan.formJson
import run.shepherd.android.plan.gate
import run.shepherd.android.plan.json
import run.shepherd.android.plan.planning

/** The cases of `PlanGateChipTests.swift` and the routing cases of `IOSPlanTests.swift`. */
class PlanGateChipTest {
    private val changes = gate(PlanDecision.changes_requested)
    private val error = gate(PlanDecision.error)
    private val approved = gate()
    private val edited = gate(live = "edited")
    private val executing = planning().copy(planPhase = PlanPhase.executing)
    private val future = planning().copy(planPhase = PlanPhase.unknown_default_open_api)
    private val free = session()

    @Test
    fun `without a phase there is no chip`() {
        for (gate in listOf(null, changes, approved, error)) for (reviewing in listOf(false, true))
            assertNull(PlanGateChip.chip(free, gate, reviewing))
    }

    @Test
    fun `during execution the plan can only be viewed`() {
        for (reviewing in listOf(false, true)) {
            assertNull(PlanGateChip.chip(executing, null, reviewing))
            assertEquals(Chip.View, PlanGateChip.chip(executing, changes, reviewing))
            assertEquals(Chip.View, PlanGateChip.chip(executing, approved, reviewing))
            assertEquals(Chip.Edited, PlanGateChip.chip(executing, edited, reviewing))
            assertNull(PlanGateChip.badge(executing, edited, reviewing), "a list has no room for it")
        }
    }

    @Test
    fun `reviewing comes before changes, ready, error and planning`() {
        for (session in listOf(planning(), future)) {
            assertEquals(Chip.Reviewing, PlanGateChip.chip(session, changes, true))
            assertEquals(Chip.Changes(1, 3), PlanGateChip.chip(session, changes.copy(approved = true), false))
            assertEquals(Chip.Ready, PlanGateChip.chip(session, error.copy(approved = true), false))
            assertEquals(Chip.Error, PlanGateChip.chip(session, error, false))
            assertEquals(Chip.Planning, PlanGateChip.chip(session, approved.copy(approved = false), false))
            assertEquals(Chip.Planning, PlanGateChip.chip(session, null, false))
        }
    }

    @Test
    fun `edited needs an approval and another hash`() {
        assertFalse(PlanGateChip.edited(null))
        assertFalse(PlanGateChip.edited(changes.copy(livePlanHash = "edited")))
        assertFalse(PlanGateChip.edited(approved))
        assertFalse(PlanGateChip.edited(gate(live = "reviewed")))
        assertTrue(PlanGateChip.edited(edited))
        assertTrue(PlanGateChip.edited(gate(live = "")))
    }

    @Test
    fun `go needs the approval flag and the planning phase`() {
        assertTrue(PlanGateChip.canRelease(planning(), approved))
        assertTrue(PlanGateChip.canRelease(planning(), edited))
        assertFalse(PlanGateChip.canRelease(planning(), approved.copy(approved = false)))
        assertFalse(PlanGateChip.canRelease(planning(), null))
        for (session in listOf(free, executing, future)) assertFalse(PlanGateChip.canRelease(session, approved))
    }

    @Test
    fun `a stall is resolved only when every condition holds`() {
        assertTrue(PlanGateChip.canResolveStall(planning(), STALLED, false))
        assertTrue(PlanGateChip.canResolveStall(planning(SessionStatus.blocked), STALLED.copy(round = 4), false))
        assertTrue(PlanGateChip.canResolveStall(planning(SessionStatus.unknown_default_open_api), STALLED, false))
        // The last round may still be running; the operator can step in all the same.
        assertTrue(PlanGateChip.canResolveStall(planning(), STALLED.copy(finalRoundPending = true), false))
        for (session in listOf(free, executing, future, planning(SessionStatus.running)))
            assertFalse(PlanGateChip.canResolveStall(session, STALLED, false))
        assertFalse(PlanGateChip.canResolveStall(planning(), STALLED, true))
        for (gate in listOf(null, STALLED.copy(round = 2), gate(PlanDecision.error, 3), gate(round = 3)))
            assertFalse(PlanGateChip.canResolveStall(planning(), gate, false))
    }

    @Test
    fun `the last round counts as stalled after more than fifteen minutes`() {
        fun rework(gate: run.shepherd.android.api.models.PlanGate, now: Long) = PlanGateChip.rework(planning(), gate, now)
        assertTrue(rework(changes, 900_001), "below the cap time doesn't matter")
        assertFalse(rework(STALLED, 0))
        val last = STALLED.copy(finalRoundPending = true)
        assertTrue(rework(last, 900_000))
        assertFalse(rework(last, 900_001))
    }

    @Test
    fun `a review is offered while planning and for an edited plan in execution`() {
        for (gate in listOf(null, changes, approved, edited)) {
            assertTrue(PlanGateChip.offersReview(planning(), gate))
            assertFalse(PlanGateChip.offersReview(free, gate))
            assertFalse(PlanGateChip.offersReview(future, gate))
        }
        for (gate in listOf(null, changes, approved)) assertFalse(PlanGateChip.offersReview(executing, gate))
        assertTrue(PlanGateChip.offersReview(executing, edited))
    }

    @Test
    fun `a running review comes before the approval as the reason`() {
        assertEquals(ReviewBlock.Reviewing, PlanGateChip.reviewBlock(planning(), approved, true))
        assertEquals(ReviewBlock.Reviewing, PlanGateChip.reviewBlock(planning(), null, true))
        assertEquals(ReviewBlock.Approved, PlanGateChip.reviewBlock(planning(), approved, false))
        for (session in listOf(planning(), executing)) {
            assertNull(PlanGateChip.reviewBlock(session, edited, false))
            assertEquals(ReviewBlock.Reviewing, PlanGateChip.reviewBlock(session, edited, true))
        }
        for (gate in listOf(null, changes, error)) assertNull(PlanGateChip.reviewBlock(planning(), gate, false))
        for (session in listOf(free, executing, future)) assertNull(PlanGateChip.reviewBlock(session, approved, true))
    }

    @Test
    fun `every question of every form needs an answer of its own`() {
        assertFalse(PlanGateChip.questionsUnanswered(null))
        val inert = listOf(json("""{"type":"rich-text","id":"t","markdown":"x"}"""), json("""{"type":"later","markdown":"x"}"""))
        assertFalse(PlanGateChip.questionsUnanswered(gate(blocks = inert)))
        val other = "pq1-" + "b".repeat(60)
        val two = gate(blocks = listOf(formJson(), formJson(other)))
        assertTrue(PlanGateChip.questionsUnanswered(two))
        assertTrue(PlanGateChip.questionsUnanswered(two.copy(answeredQuestionKeys = FORM_KEYS)))
        val all = FORM_KEYS + FORM_KEYS.map { it.replace(FORM_ID, other) }
        assertFalse(PlanGateChip.questionsUnanswered(two.copy(answeredQuestionKeys = all + "unrelated q")))
        for (separator in listOf(":", "/", "  ", "\t")) {
            val wrong = FORM_KEYS.map { it.replace(" ", separator) }
            assertTrue(PlanGateChip.questionsUnanswered(gate(blocks = listOf(formJson())).copy(answeredQuestionKeys = wrong)))
        }
    }

    @Test
    fun `a session that waits for a plan decision opens on the plan`() {
        assertTrue(PlanGateChip.opensPlan(planning(), changes.copy(blocks = listOf(formJson()))))
        assertTrue(PlanGateChip.opensPlan(planning(), approved))
        assertTrue(PlanGateChip.opensPlan(planning(), STALLED))
        assertTrue(PlanGateChip.opensPlan(planning(SessionStatus.blocked), null))
        assertTrue(PlanGateChip.opensPlan(planning().copy(autopilotPaused = true), null))
        assertFalse(PlanGateChip.opensPlan(planning(SessionStatus.running), null))
        assertFalse(PlanGateChip.opensPlan(planning(), changes))
        assertFalse(PlanGateChip.opensPlan(executing, approved))
        assertFalse(PlanGateChip.opensPlan(session(status = SessionStatus.blocked), approved))
    }

    @Test
    fun `every chip has a label and an explanation`() {
        val all = listOf(Chip.View, Chip.Edited, Chip.Reviewing, Chip.Changes(1, 3), Chip.Ready, Chip.Error, Chip.Planning)
        assertEquals(all.size, all.map { PlanGateChip.label(it).text }.toSet().size)
        assertEquals(all.size, all.map { PlanGateChip.status(it, false) }.toSet().size)
        assertNotNull(PlanGateChip.status(Chip.Changes(1, 3), true).takeIf { it != PlanGateChip.status(Chip.Changes(1, 3), false) })
    }
}
