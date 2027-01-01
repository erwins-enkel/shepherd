package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus

/** The cases of `HerdClassifierTests.swift`, and the precedence ones of `HerdPartitionTests.swift`. */
class HerdClassifierTest {
    private val idle = session()
    private val running = session(status = SessionStatus.running)
    private val blocked = session(status = SessionStatus.blocked)
    private val ready = idle.copy(readyToMerge = true)
    private val open = git()
    private val pending = git(checks = ChecksState.pending)
    private val failed = git(checks = ChecksState.failure)

    private fun stage(session: Session, git: GitState?, ctx: HerdContext = HerdContext()) =
        HerdClassifier.stageOf(session, git, ctx)

    @Test
    fun `no checks count as green only without CI`() {
        assertFalse(HerdClassifier.checksCleared(ChecksState.none, false))
        assertTrue(HerdClassifier.checksCleared(ChecksState.none, true))
        assertTrue(HerdClassifier.checksCleared(ChecksState.success, false))
        for (checks in listOf(ChecksState.failure, ChecksState.pending, ChecksState.unknown_default_open_api))
            assertFalse(HerdClassifier.checksCleared(checks, true))
    }

    @Test
    fun `shelved outranks everything, and unshelved the session is where it was`() {
        val cases =
            listOf(
                ready to git(PrState.merged),
                idle.copy(mergingSince = 0) to open,
                ready to null,
                idle to failed,
                idle to open.copy(reviewBlock = reviewBlock),
                running to null,
                blocked to pending,
            )
        for ((session, git) in cases) {
            assertEquals(HerdStage.Shelved, stage(session.copy(shelved = true), git, HerdContext(reviewing = true, planRework = true)))
            assertEquals(stage(session, git), stage(session.copy(shelved = false), git))
        }
    }

    @Test
    fun `merged outranks everything but shelved`() {
        val git = git(PrState.merged, ChecksState.failure)
        val ctx = HerdContext(reviewing = true, planRework = true)
        assertEquals(HerdStage.Merged, stage(ready.copy(mergingSince = 0), git, ctx))
    }

    @Test
    fun `merging outranks rework and ready until it expires`() {
        val session = ready.copy(mergingSince = 0)
        val git = open.copy(reviewBlock = reviewBlock)
        assertEquals(HerdStage.Merging, stage(session, git))
        assertEquals(HerdStage.NeedsRework, stage(session, git, HerdContext(now = HerdPartition.MERGING_WINDOW_MS)))
        assertEquals(HerdStage.Merging, stage(session, null))
        assertEquals(HerdStage.Merging, stage(idle.copy(mergingSince = 0), pending))
    }

    @Test
    fun `ready outranks a running review and CI`() {
        assertEquals(HerdStage.Ready, stage(ready, pending, HerdContext(reviewing = true)))
        assertEquals(HerdStage.Ready, stage(ready, null))
        assertEquals(HerdStage.Ready, stage(ready, null, HerdContext(reviewing = true)))
        assertEquals(HerdStage.Ready, stage(ready, open))
        assertEquals(
            HerdStage.Ready,
            stage(running.copy(readyToMerge = true), failed, HerdContext(planRework = true)),
        )
    }

    @Test
    fun `needs rework only when idle, open and cleared`() {
        val git = open.copy(reviewBlock = reviewBlock)
        assertEquals(HerdStage.NeedsRework, stage(idle, git))
        assertEquals(HerdStage.Active, stage(running, git))
        assertEquals(HerdStage.Active, stage(blocked, git))
        assertEquals(HerdStage.ReviewerRunning, stage(idle, git, HerdContext(reviewing = true)))
        assertEquals(HerdStage.CiRunning, stage(idle, pending.copy(reviewBlock = reviewBlock)))
        assertEquals(HerdStage.Active, stage(idle, git(PrState.closed).copy(reviewBlock = reviewBlock)))
        assertFalse(HerdClassifier.isIdleOpenCleared(idle, null, HerdContext()))
        assertFalse(HerdClassifier.isIdleOpenCleared(running, git, HerdContext(planRework = true)))
        assertEquals(HerdStage.NeedsRework, stage(ready, git))
    }

    @Test
    fun `branch protection blocks without a review block`() {
        val git = open.copy(mergeStateStatus = MergeStateStatus.blocked)
        assertEquals(HerdStage.BranchProtectionBlocked, stage(ready, git))
        assertEquals(HerdStage.NeedsRework, stage(idle, git.copy(reviewBlock = reviewBlock)))
    }

    @Test
    fun `a running review outranks rework and CI and needs no pull request`() {
        val ctx = HerdContext(reviewing = true, planRework = true)
        assertEquals(HerdStage.ReviewerRunning, stage(running, failed, ctx))
        assertEquals(HerdStage.ReviewerRunning, stage(running, null, ctx))
    }

    @Test
    fun `running rework outranks CI and counts working while blocked`() {
        val ctx = HerdContext(workingBlocked = mapOf(blocked.id to true), verdict = verdict())
        assertEquals(HerdStage.ReworkRunning, stage(blocked, pending, ctx))
        assertEquals(HerdStage.ReworkRunning, stage(blocked, null, ctx))
        assertEquals(HerdStage.ReworkRunning, stage(running, failed, HerdContext(planRework = true)))
    }

    @Test
    fun `CI stages need an open pull request and outrank draft and handoff`() {
        val waiting = open.copy(isDraft = true, handoff = PrHandoff.reviewer)
        assertEquals(HerdStage.CiRunning, stage(idle, waiting.copy(checks = ChecksState.pending)))
        assertEquals(HerdStage.CiFailed, stage(idle, waiting.copy(checks = ChecksState.failure)))
        assertEquals(HerdStage.Active, stage(idle, git(PrState.closed, ChecksState.pending)))
        assertEquals(HerdStage.Active, stage(idle, git(PrState.none, ChecksState.failure)))
    }

    @Test
    fun `green and idle splits by draft, then handoff`() {
        for (handoff in listOf(PrHandoff.reviewer, PrHandoff.merger))
            assertEquals(HerdStage.DraftAwaitingSignoff, stage(idle, open.copy(isDraft = true, handoff = handoff)))
        assertEquals(HerdStage.WaitingOnReviewer, stage(idle, open.copy(handoff = PrHandoff.reviewer)))
        assertEquals(HerdStage.WaitingOnMerger, stage(idle, open.copy(handoff = PrHandoff.merger)))
        assertEquals(HerdStage.AwaitingMerge, stage(idle, open))
        assertEquals(HerdStage.AwaitingMerge, stage(idle, git(checks = ChecksState.none).copy(noCi = true)))
        assertEquals(HerdStage.AwaitingMerge, stage(idle, open.copy(handoff = PrHandoff.unknown_default_open_api)))
    }

    @Test
    fun `active without a settled pull request`() {
        assertEquals(HerdStage.Active, stage(idle, null))
        assertEquals(HerdStage.Active, stage(idle, git(checks = ChecksState.none)))
        assertEquals(HerdStage.Active, stage(idle, git(PrState.unknown_default_open_api)))
    }

    @Test
    fun `the handoff reads the raw status`() {
        val ctx = HerdContext(workingBlocked = mapOf(blocked.id to true))
        assertEquals(HerdStage.Active, stage(blocked, open.copy(handoff = PrHandoff.reviewer), ctx))
    }

    @Test
    fun `a stale verdict proves the review but gives no colour`() {
        val git = open.copy(headSha = "new")
        val info = HerdClassifier.deriveStage(idle, git, verdict(), false)
        assertEquals(StepperReview.None, info.review)
        assertEquals(StepperStage.Review, info.reached)
    }

    @Test
    fun `staleness needs two different heads on an open pull request`() {
        assertTrue(HerdClassifier.verdictStale(verdict(), open.copy(headSha = "new")))
        assertFalse(HerdClassifier.verdictStale(verdict(), null))
        assertFalse(HerdClassifier.verdictStale(null, open.copy(headSha = "new")))
        for (head in listOf(null, "", "x"))
            assertFalse(HerdClassifier.verdictStale(verdict(), open.copy(headSha = head)))
        assertFalse(HerdClassifier.verdictStale(verdict().copy(headSha = ""), open.copy(headSha = "new")))
        for (state in listOf(PrState.none, PrState.closed, PrState.merged))
            assertFalse(HerdClassifier.verdictStale(verdict(), git(state).copy(headSha = "new")))
    }

    @Test
    fun `rework needs a live turn and a verdict that still counts`() {
        val fresh = verdict()
        assertTrue(HerdClassifier.isReworkRunning(running, fresh, 1))
        assertFalse(HerdClassifier.isReworkRunning(idle, fresh, 1))
        assertFalse(HerdClassifier.isReworkRunning(running, fresh.copy(dismissed = true), 1))
        assertTrue(HerdClassifier.isReworkRunning(running, null, 1, planRework = true))
        assertFalse(HerdClassifier.isReworkRunning(idle, null, 1, planRework = true))
        assertFalse(HerdClassifier.isReworkRunning(blocked, fresh, 1))
        assertTrue(HerdClassifier.isReworkRunning(blocked, fresh, 1, workingBlocked = mapOf(blocked.id to true)))
        for (decision in listOf(ReviewDecision.commented, ReviewDecision.error))
            assertFalse(HerdClassifier.isReworkRunning(running, verdict(decision), 1))
        assertFalse(HerdClassifier.isReworkRunning(running, null, 1))
    }

    @Test
    fun `address rounds respect the cap, the final round's timeout and empty findings`() {
        assertEquals(AddressStallStatus.Round, HerdClassifier.addressStallStatus(verdict(), 1_000_000))
        val final = verdict().copy(addressRound = 3, finalRoundPending = true)
        assertEquals(AddressStallStatus.Final, HerdClassifier.addressStallStatus(final, 900_000))
        assertEquals(AddressStallStatus.Stalled, HerdClassifier.addressStallStatus(final, 900_001))
        val over = verdict().copy(addressRound = 4)
        assertEquals(AddressStallStatus.Stalled, HerdClassifier.addressStallStatus(over, 0))
        assertEquals(
            AddressStallStatus.Round,
            HerdClassifier.addressStallStatus(over.copy(findings = emptyList()), 1_000_000),
        )
        assertTrue(HerdClassifier.isReworkRunning(running, final, 900_000))
        assertFalse(HerdClassifier.isReworkRunning(running, final, 900_001))
    }

    @Test
    fun `readiness blocks go draft, conflict, behind, blocked`() {
        fun block(git: GitState?) = HerdClassifier.prReadinessBlock(git)
        assertNull(block(null))
        assertNull(block(git(PrState.closed).copy(isDraft = true)))
        val dirty = open.copy(mergeStateStatus = MergeStateStatus.dirty)
        assertEquals(PrReadinessBlock.Draft, block(dirty.copy(isDraft = true)))
        assertEquals(PrReadinessBlock.Conflict, block(dirty))
        val behind = open.copy(mergeStateStatus = MergeStateStatus.behind)
        assertEquals(PrReadinessBlock.Conflict, block(behind.copy(mergeable = false)))
        assertEquals(PrReadinessBlock.Behind, block(behind))
        assertEquals(PrReadinessBlock.Blocked, block(open.copy(mergeStateStatus = MergeStateStatus.blocked)))
        assertNull(block(open.copy(mergeStateStatus = MergeStateStatus.unknown)))
        assertNull(block(open))
    }

    @Test
    fun `the steps advance from planning to ready`() {
        fun info(session: Session, git: GitState? = null, reviewing: Boolean = false) =
            HerdClassifier.deriveStage(session, git, null, reviewing)
        val planning = idle.copy(planPhase = Session.PlanPhase.planning)
        assertEquals(StepperStage.Planning, info(planning).reached)
        assertFalse(info(planning).planningSkipped)
        for (phase in listOf(null, Session.PlanPhase.executing, Session.PlanPhase.unknown_default_open_api)) {
            val info = info(idle.copy(planPhase = phase))
            assertEquals(StepperStage.Implementing, info.reached)
            assertEquals(phase == null, info.planningSkipped)
            assertEquals(ChecksState.none, info.ci)
            assertNull(info.terminal)
        }
        assertEquals(StepperStage.Pr, info(planning, pending).reached)
        assertEquals(ChecksState.pending, info(planning, pending).ci)
        assertEquals(StepperStage.Review, info(idle, reviewing = true).reached)
        assertEquals(StepperReview.Reviewing, info(idle, reviewing = true).review)
        assertEquals(StepperStage.Ready, info(ready).reached)
    }

    @Test
    fun `ready is derived only when every merge condition holds`() {
        val good = open.copy(mergeable = true, headSha = "x")
        fun reached(git: GitState, verdict: ReviewVerdict? = verdict(ReviewDecision.commented)) =
            HerdClassifier.deriveStage(idle, git, verdict, false).reached
        assertEquals(StepperStage.Ready, reached(good))
        for (git in
            listOf(
                good.copy(headSha = null),
                good.copy(headSha = "other"),
                good.copy(state = PrState.closed),
                good.copy(checks = ChecksState.none, noCi = true),
                good.copy(mergeable = null),
                good.copy(mergeable = false),
                good.copy(isDraft = true),
                good.copy(mergeStateStatus = MergeStateStatus.behind),
                good.copy(mergeStateStatus = MergeStateStatus.blocked),
            )) assertEquals(StepperStage.Review, reached(git), "$git")
        assertEquals(StepperStage.Pr, reached(open.copy(mergeable = true), null))
        val approved = open.copy(mergeable = true, latestReview = review(PrReviewState.approved))
        assertEquals(StepperStage.Ready, reached(approved, null))
    }

    @Test
    fun `closed is not ready`() {
        val merged = HerdClassifier.deriveStage(idle, git(PrState.merged), null, false)
        assertEquals(StepperTerminal.Merged to StepperStage.Ready, merged.terminal to merged.reached)
        val closed = HerdClassifier.deriveStage(idle, git(PrState.closed), null, false)
        assertEquals(StepperTerminal.Closed to StepperStage.Implementing, closed.terminal to closed.reached)
    }

    @Test
    fun `a person's review counts however old the critic's is`() {
        fun review(git: GitState?, verdict: ReviewVerdict?, reviewing: Boolean = false) =
            HerdClassifier.deriveStage(idle, git, verdict, reviewing).review
        val approved = open.copy(headSha = "x", latestReview = review(PrReviewState.approved))
        val changes = open.copy(headSha = "new", latestReview = review(PrReviewState.changes_requested))
        val error = verdict(ReviewDecision.error)
        assertEquals(StepperReview.Reviewing, review(approved, verdict(), reviewing = true))
        assertEquals(StepperReview.Changes, review(approved, verdict()))
        assertEquals(StepperReview.Approved, review(approved, error))
        assertEquals(StepperReview.Error, review(null, error))
        assertEquals(StepperReview.None, review(open.copy(headSha = "new"), error))
        assertEquals(StepperReview.Changes, review(changes, verdict()))
        assertEquals(StepperReview.None, review(null, null))
    }
}
