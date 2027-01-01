package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.CompletedEpic.LandingRebasePauseReason
import run.shepherd.android.api.models.CompletedEpic.Outcome
import run.shepherd.android.api.models.EpicLandingState
import run.shepherd.android.api.models.LandingCiAutomation
import run.shepherd.android.api.models.LandingCiRepairStage
import run.shepherd.android.api.models.LandingCiRepairStage.SkipReason
import run.shepherd.android.api.models.LandingCiRerunStage
import run.shepherd.android.api.models.LandingStageStatus
import run.shepherd.android.epics.LandingCard.Marker
import run.shepherd.android.epics.LandingCard.Target
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.LandingAction

/** The cases of `CompletedEpicsTests.swift` and `IOSSucceededEpicsTests.swift` that are about what is shown. */
class LandingCardTest {
    private val minute = 60_000L
    private val day = 86_400_000L
    private val base = completed()
    private val end = base.completedAt
    private val ready = base.copy(landingChecks = ChecksState.success, landingMergeable = true, landingReady = true)
    private val red = base.copy(landingChecks = ChecksState.failure, landingMergeable = true)

    private fun ci(
        reruns: LandingStageStatus,
        repair: LandingStageStatus,
        rerunSkip: LandingCiRerunStage.SkipReason? = null,
        repairSkip: SkipReason? = null,
        session: String? = null,
    ) =
        LandingCiAutomation(
            LandingCiRerunStage(reruns, 1, 1, rerunSkip),
            LandingCiRepairStage(repair, 0, 1, repairSkip, session, null),
        )

    private val done = LandingStageStatus.done
    private val retrying = red.copy(landingCiAutomation = ci(LandingStageStatus.running, LandingStageStatus.pending))
    private val spent = red.copy(landingCiAutomation = ci(done, done, session = "sess_repair"))

    private fun card(epic: CompletedEpic, now: Long = end + 12 * minute, sending: Boolean = false) = LandingCard(epic, now, sending)

    @Test
    fun `every state of the landing is one situation`() {
        val cases =
            listOf(
                base.copy(landingState = EpicLandingState.pending, landingPrNumber = null) to LandingSituation.Preparing,
                base.copy(landingChecks = ChecksState.pending, landingMergeable = true) to LandingSituation.Checking,
                base.copy(landingRepairing = true, landingMergeable = false) to LandingSituation.Repairing,
                retrying to LandingSituation.CiRetrying,
                spent to LandingSituation.CiFailed,
                base.copy(landingMergeable = false) to LandingSituation.Conflicts,
                base.copy(landingState = EpicLandingState.none) to LandingSituation.NothingToLand,
                ready to LandingSituation.Ready,
                base.copy(landingState = EpicLandingState.merged) to LandingSituation.Landed,
                base.copy(landingState = EpicLandingState.error) to LandingSituation.Error,
                ready.copy(landingReady = false) to LandingSituation.NotReady,
                base.copy(landingState = EpicLandingState.unknown_default_open_api) to LandingSituation.Checking,
            )
        for ((epic, situation) in cases) assertEquals(situation, LandingStatus(epic).situation)
        assertEquals(LandingSituation.Landing, LandingStatus(ready, sending = true).situation)
        assertEquals(LandingSituation.entries.toSet(), cases.mapTo(mutableSetOf(LandingSituation.Landing)) { it.second })
    }

    @Test
    fun `only a ready one with a pull request can be landed`() {
        assertTrue(LandingStatus(ready).canLand)
        for (epic in listOf(ready.copy(landingPrNumber = null), base, ready.copy(landingState = EpicLandingState.merged))) {
            assertFalse(LandingStatus(epic).canLand)
            assertNull(card(epic).question)
        }
    }

    @Test
    fun `a red check offers an agent only on GitHub`() {
        val skipped = LandingStageStatus.skipped
        val off = LandingStatus(red.copy(landingCiAutomation = ci(done, skipped, repairSkip = SkipReason.autoMinusDrainMinusOff)))
        assertEquals(true to LandingStatus.CiFailure.DrainOff, off.canRepairCi to off.ciFailure)
        val noGithub = ci(skipped, skipped, LandingCiRerunStage.SkipReason.noMinusGithub, SkipReason.noMinusGithub)
        val gitea = LandingStatus(red.copy(landingCiAutomation = noGithub))
        assertEquals(false to LandingStatus.CiFailure.Unsupported, gitea.canRepairCi to gitea.ciFailure)
    }

    @Test
    fun `only a conflict can be resolved`() {
        fun status(reason: LandingRebasePauseReason) = LandingStatus(base.copy(landingRebasePauseReason = reason))
        for (reason in LandingRebasePauseReason.entries) {
            assertEquals(LandingSituation.Conflicts, status(reason).situation)
            assertEquals(reason == LandingRebasePauseReason.conflict, status(reason).canResolveConflicts)
        }
    }

    @Test
    fun `landing asks first and warns about migrations`() {
        val card = card(ready.copy(migrationPaths = listOf("a.sql", "b.sql")))
        assertEquals(listOf<Target>(Target.Act(LandingAction.Land)), card.buttons.map { it.target })
        assertNull(card.locked)
        assertEquals(words(R.string.integrated_epics_finished_ago, "12m"), card.finished)
        assertEquals(
            LandingCard.Question(
                words(R.string.integrated_epics_land_confirm_prompt, 210),
                words(R.string.integrated_epics_land_confirm_body, 1, 193),
                words(R.string.integrated_epics_land_confirm_migration_warn, 2),
            ),
            card.question,
        )
        assertNull(assertNotNull(card(ready).question).warning)
        assertEquals(listOf(Marker.Done, Marker.Done, Marker.Ready, Marker.Open), card.steps.map { it.marker })
    }

    @Test
    fun `one that can't be landed says why and what helps`() {
        val card = card(spent)
        assertEquals(words(R.string.integrated_epics_land_not_ready_ci_failing), card.locked)
        assertEquals(words(R.string.integrated_epics_heading_ci_after_repair), card.heading)
        assertEquals(
            listOf(
                Target.Act(LandingAction.RepairCi),
                Target.OpenSession("sess_repair"),
                Target.Link("https://github.com/team/calendar/pull/210/checks"),
            ),
            card.buttons.map { it.target },
        )
        assertEquals(words(R.string.integrated_epics_repair_ci_again), card.buttons.first().label)
        assertEquals(listOf(words(R.string.integrated_epics_repair_ci_hint)), card.notes)
        assertEquals(Marker.Failed, card.steps[2].marker)
    }

    @Test
    fun `with nothing to land it leads to the issue or can be removed`() {
        val card = card(base.copy(landingState = EpicLandingState.none))
        assertEquals(
            listOf(Target.Link("https://github.com/team/calendar/issues/193"), Target.Act(LandingAction.Dismiss)),
            card.buttons.map { it.target },
        )
        assertNull(card.locked)
        val landed = card(base.copy(landingState = EpicLandingState.merged, migrationPaths = listOf("1.sql")))
        assertEquals(listOf<Target>(Target.Act(LandingAction.AckMigrations)), landed.buttons.map { it.target })
        assertEquals(listOf(words(R.string.epic_migrations_pending, 1)), landed.notes)
        assertTrue(landed.steps.all { it.marker == Marker.Done })
    }

    @Test
    fun `children name their pull request or their issue`() {
        val card = card(base)
        assertEquals(words(R.string.integrated_epics_children_heading, 1, 2), card.childrenHeading)
        assertEquals(listOf(words(R.string.integrated_epics_pr_ref, 201), Words.Plain("#189")), card.children.map { it.ref })
        assertEquals(words(R.string.integrated_epics_child_closed), card.children.last().note)
        assertEquals(listOf("Views", null), card.children.map { it.title })
    }

    @Test
    fun `what lies too long is flagged, by this phone's clock`() {
        assertEquals(
            listOf(words(R.string.integrated_epics_land_stranded, "6d")),
            card(ready.copy(landingStranded = true), end + 6 * day).flags,
        )
        val timed =
            ready.copy(
                landingStranded = false,
                landingStrandedAt = end + day,
                landingConflictSince = end,
                landingConflictStranded = false,
                landingConflictStrandedAt = end + 60 * minute,
            )
        assertEquals(emptyList(), card(timed, end + minute).flags)
        assertEquals(
            listOf(R.string.integrated_epics_land_stranded, R.string.integrated_epics_land_conflict_stranded).map { words(it, "2d") },
            card(timed, end + 2 * day).flags,
        )
    }

    @Test
    fun `a step runs only while Shepherd is on it`() {
        val working = listOf(base.copy(landingState = EpicLandingState.pending), base.copy(landingRepairing = true), retrying)
        assertTrue(working.all { card(it).steps[2].marker == Marker.Running && card(it).status.turn == LandingTurn.Nobody })
        assertEquals(Marker.Running, card(ready, sending = true).steps[2].marker)
        val idle = listOf(spent, base.copy(landingMergeable = false), ready, base.copy(landingState = EpicLandingState.merged))
        assertTrue(idle.none { epic -> card(epic).steps.any { it.marker == Marker.Running } })
    }

    @Test
    fun `the band is in order of whose turn it is and counts the operator's`() {
        fun numbered(epic: CompletedEpic, number: Long) = epic.copy(parentIssueNumber = number)
        val all =
            listOf(
                numbered(base.copy(landingState = EpicLandingState.merged), 1),
                numbered(base.copy(landingChecks = ChecksState.pending), 2),
                numbered(base.copy(landingMergeable = false), 3),
                numbered(ready, 4),
            )
        assertEquals(listOf<Long>(4, 3, 2, 1), LandingCard.sorted(all).map { it.parentIssueNumber })
        assertEquals(2, LandingCard.waiting(all))
        assertEquals(1, LandingCard.waiting(all, setOf(all.last().key)), "one that is being landed waits for nobody")
        assertEquals(words(R.string.native_epics_waiting_on_you_one), LandingCard.waitingText(1))
        assertEquals(words(R.string.integrated_epics_waiting_on_you, 3), LandingCard.waitingText(3))
    }

    private fun outcome(epic: CompletedEpic) = EpicOutcome(epic, end + minute) { "at $it" }

    @Test
    fun `an outcome stays true to what happened`() {
        val landed = outcome(base.copy(outcome = Outcome.landed))
        assertEquals(words(R.string.succeeded_epics_short_landed, 1, 2, 210), landed.summary)
        assertEquals(LandingAction.Acknowledge, landed.confirm)
        assertEquals(words(R.string.epic_history_unconfirmed), landed.facts.last().second)
        assertEquals(
            words(R.string.succeeded_epics_short_landed_nonum, 1, 2),
            outcome(base.copy(outcome = Outcome.landed, landingPrNumber = null)).summary,
        )
        val confirmed = outcome(base.copy(outcome = Outcome.landed, acknowledgedAt = 7))
        assertNull(confirmed.confirm)
        assertEquals<Words>(Words.Plain("at 7"), confirmed.facts.last().second)
        for (other in listOf(Outcome.closedMinusUnlanded, Outcome.unknown_default_open_api, null)) {
            val closed = outcome(base.copy(outcome = other))
            assertEquals(false to null, closed.succeeded to closed.confirm)
            assertEquals(1, closed.facts.size)
        }
    }

    @Test
    fun `open migrations are confirmed along with the success`() {
        val row = outcome(base.copy(outcome = Outcome.incremental, migrationPaths = listOf("1.sql")))
        assertEquals(words(R.string.succeeded_epics_short_incremental, 2), row.summary)
        assertEquals(LandingAction.AckMigrations, row.confirm)
        assertEquals(words(R.string.succeeded_epics_ack_migrations), row.confirmLabel)
        assertNotNull(row.warning)
    }

    @Test
    fun `successes are sorted by when they came`() {
        val first = base.copy(parentIssueNumber = 1, completedAt = 5)
        val late = base.copy(parentIssueNumber = 2, completedAt = 1, succeededAt = 9)
        assertEquals(listOf<Long>(2, 1), EpicOutcome.sorted(listOf(first, late)).map { it.parentIssueNumber })
    }
}
