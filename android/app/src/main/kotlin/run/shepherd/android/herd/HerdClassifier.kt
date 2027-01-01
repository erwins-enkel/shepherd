package run.shepherd.android.herd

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

/** What besides the session and its pull request decides the stage. */
data class HerdContext(
    val workingBlocked: Map<String, Boolean> = emptyMap(),
    val backgroundBusy: Map<String, Boolean> = emptyMap(),
    /** A critic or a plan review is in flight. */
    val reviewing: Boolean = false,
    val verdict: ReviewVerdict? = null,
    val planRework: Boolean = false,
    val now: Long = 0,
)

/** The five steps of the progress bar, independent of the stages of the list. */
enum class StepperStage { Planning, Implementing, Pr, Review, Ready }

enum class StepperReview { None, Reviewing, Changes, Approved, Error }

enum class StepperTerminal { Merged, Closed }

enum class PrReadinessBlock { Draft, Conflict, Behind, Blocked }

enum class AddressStallStatus { Round, Final, Stalled }

data class StepperInfo(
    val reached: StepperStage,
    val ci: ChecksState,
    val terminal: StepperTerminal?,
    val review: StepperReview,
    val planningSkipped: Boolean,
)

/** Where a session stands (`HerdClassifier.swift`). */
object HerdClassifier {
    /** Without CI in the repository, "no checks" is as good as green. */
    fun checksCleared(checks: ChecksState, noCi: Boolean): Boolean =
        checks == ChecksState.success || (noCi && checks == ChecksState.none)

    /** An open, green pull request whose session does nothing. Reads the raw status. */
    private fun isGreenIdle(session: Session, git: GitState?): Boolean =
        git != null &&
            git.state == PrState.`open` &&
            checksCleared(git.checks, git.noCi ?: false) &&
            session.status != SessionStatus.running &&
            session.status != SessionStatus.blocked

    fun isIdleOpenCleared(session: Session, git: GitState?, ctx: HerdContext): Boolean =
        isGreenIdle(session, git) &&
            !ctx.reviewing &&
            !isReworkRunning(session, ctx.verdict, ctx.now, ctx.planRework, ctx.workingBlocked, ctx.backgroundBusy)

    /** The first match wins, so the order is the rule. */
    private fun terminalStage(session: Session, git: GitState?, ctx: HerdContext): HerdStage? {
        if (session.shelved == true) return HerdStage.Shelved
        if (git?.state == PrState.merged) return HerdStage.Merged
        if (HerdPartition.isMerging(session, ctx.now)) return HerdStage.Merging
        if (isIdleOpenCleared(session, git, ctx)) {
            if (git?.reviewBlock != null) return HerdStage.NeedsRework
            if (git?.mergeStateStatus == MergeStateStatus.blocked) return HerdStage.BranchProtectionBlocked
        }
        // Needs no pull request, and outranks a review in flight and CI.
        if (session.readyToMerge) return HerdStage.Ready
        if (ctx.reviewing) return HerdStage.ReviewerRunning
        if (isReworkRunning(session, ctx.verdict, ctx.now, ctx.planRework, ctx.workingBlocked, ctx.backgroundBusy))
            return HerdStage.ReworkRunning
        if (git?.state == PrState.`open`) {
            if (git.checks == ChecksState.pending) return HerdStage.CiRunning
            if (git.checks == ChecksState.failure) return HerdStage.CiFailed
        }
        return null
    }

    fun handoffStage(git: GitState): HerdStage =
        when {
            git.isDraft == true -> HerdStage.DraftAwaitingSignoff
            git.handoff == PrHandoff.reviewer -> HerdStage.WaitingOnReviewer
            git.handoff == PrHandoff.merger -> HerdStage.WaitingOnMerger
            else -> HerdStage.AwaitingMerge
        }

    fun stageOf(session: Session, git: GitState?, ctx: HerdContext): HerdStage =
        terminalStage(session, git, ctx)
            ?: if (git != null && isGreenIdle(session, git)) handoffStage(git) else HerdStage.Active

    /** Reads the status shown: a session that works while blocked or in the background is working. */
    fun isReworkRunning(
        session: Session,
        verdict: ReviewVerdict?,
        now: Long,
        planRework: Boolean = false,
        workingBlocked: Map<String, Boolean> = emptyMap(),
        backgroundBusy: Map<String, Boolean> = emptyMap(),
    ): Boolean {
        if (HerdPartition.displayStatus(session, workingBlocked, backgroundBusy) != SessionStatus.running) return false
        if (planRework) return true
        return verdict != null &&
            verdict.decision == ReviewDecision.changes_requested &&
            verdict.dismissed != true &&
            addressStallStatus(verdict, now) != AddressStallStatus.Stalled
    }

    fun addressStallStatus(verdict: ReviewVerdict, now: Long): AddressStallStatus =
        when {
            verdict.addressRound < verdict.addressCap || verdict.findings.isEmpty() -> AddressStallStatus.Round
            !verdict.finalRoundPending -> AddressStallStatus.Stalled
            now - verdict.updatedAt > verdict.finalRoundTimeoutMs -> AddressStallStatus.Stalled
            else -> AddressStallStatus.Final
        }

    /** Only two known, different heads on an open pull request prove it. */
    fun verdictStale(verdict: ReviewVerdict?, git: GitState?): Boolean {
        if (verdict == null || git == null || git.state != PrState.`open`) return false
        val head = git.headSha
        return verdict.headSha.isNotEmpty() && !head.isNullOrEmpty() && verdict.headSha != head
    }

    fun prReadinessBlock(git: GitState?): PrReadinessBlock? =
        when {
            git == null || git.state != PrState.`open` -> null
            git.isDraft == true -> PrReadinessBlock.Draft
            git.mergeStateStatus == MergeStateStatus.dirty || git.mergeable == false -> PrReadinessBlock.Conflict
            git.mergeStateStatus == MergeStateStatus.behind -> PrReadinessBlock.Behind
            git.mergeStateStatus == MergeStateStatus.blocked -> PrReadinessBlock.Blocked
            else -> null
        }

    private fun isReviewOk(git: GitState?, verdict: ReviewVerdict?): Boolean {
        if (git?.latestReview?.state == PrReviewState.approved) return true
        val head = git?.headSha ?: return false
        return verdict?.decision == ReviewDecision.commented && verdict.headSha == head
    }

    /** Unlike the handoff, a repository without CI doesn't count as green here. */
    private fun isDerivedReady(git: GitState?, reviewOk: Boolean): Boolean =
        git != null &&
            git.state == PrState.`open` &&
            git.checks == ChecksState.success &&
            git.mergeable == true &&
            prReadinessBlock(git) == null &&
            reviewOk

    private fun review(
        reviewing: Boolean,
        reviewOk: Boolean,
        verdict: ReviewVerdict?,
        git: GitState?,
    ): StepperReview {
        val decision = verdict?.decision.takeUnless { verdictStale(verdict, git) }
        return when {
            reviewing -> StepperReview.Reviewing
            // A stale critic verdict says nothing about what a person asked for.
            decision == ReviewDecision.changes_requested ||
                git?.latestReview?.state == PrReviewState.changes_requested -> StepperReview.Changes
            reviewOk -> StepperReview.Approved
            decision == ReviewDecision.error -> StepperReview.Error
            else -> StepperReview.None
        }
    }

    /** The furthest step reached. Even a stale verdict proves that a review took place. */
    fun deriveStage(session: Session, git: GitState?, verdict: ReviewVerdict?, reviewing: Boolean): StepperInfo {
        val reviewOk = isReviewOk(git, verdict)
        val reached =
            when {
                session.readyToMerge || git?.state == PrState.merged || isDerivedReady(git, reviewOk) ->
                    StepperStage.Ready
                reviewing || verdict != null || git?.latestReview != null -> StepperStage.Review
                git?.state == PrState.`open` -> StepperStage.Pr
                session.planPhase == Session.PlanPhase.planning -> StepperStage.Planning
                else -> StepperStage.Implementing
            }
        return StepperInfo(
            reached = reached,
            ci = git?.checks ?: ChecksState.none,
            terminal =
                when (git?.state) {
                    PrState.merged -> StepperTerminal.Merged
                    PrState.closed -> StepperTerminal.Closed
                    else -> null
                },
            review = review(reviewing, reviewOk, verdict, git),
            planningSkipped = session.planPhase == null,
        )
    }
}
