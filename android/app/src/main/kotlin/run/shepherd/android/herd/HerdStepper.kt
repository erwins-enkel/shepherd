package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState

data class StepperSegment(val stage: StepperStage, val state: State, val mark: Mark?) {
    enum class State { Done, Active, Pending, Skipped }

    enum class Mark(val text: Int, val tint: Tint) {
        CiSuccess(R.string.activity_ci_success, Tint.Green),
        CiPending(R.string.activity_ci_pending, Tint.Amber),
        CiFailure(R.string.activity_ci_failure, Tint.Red),
        Reviewing(R.string.activity_review_reviewing, Tint.Amber),
        Changes(R.string.activity_review_changes, Tint.Red),
        Approved(R.string.activity_review_approved, Tint.Green),
    }

    val hollow: Boolean
        get() = state == State.Skipped

    /** Drawn thicker and outlined, so it doesn't depend on seeing the colour. */
    val needsAttention: Boolean
        get() = mark == Mark.CiFailure || mark == Mark.Changes

    val outlined: Boolean
        get() = needsAttention || hollow

    val tint: Tint
        get() =
            mark?.tint
                ?: when (state) {
                    State.Active -> Tint.Bright
                    State.Done, State.Skipped -> Tint.Muted
                    State.Pending -> Tint.Pending
                }
}

/** The progress bar of a card (`HerdStepper.swift`). */
data class HerdStepper(val info: StepperInfo) {
    /** None once the pull request is merged or closed. */
    val segments: List<StepperSegment> =
        if (info.terminal != null) emptyList() else StepperStage.entries.map { StepperSegment(it, state(it), mark(it)) }

    private fun state(stage: StepperStage) =
        when {
            stage == StepperStage.Planning && info.planningSkipped -> StepperSegment.State.Skipped
            stage < info.reached -> StepperSegment.State.Done
            stage == info.reached -> StepperSegment.State.Active
            else -> StepperSegment.State.Pending
        }

    private fun mark(stage: StepperStage): StepperSegment.Mark? =
        when {
            stage > info.reached -> null
            stage == StepperStage.Pr ->
                when (info.ci) {
                    ChecksState.success -> StepperSegment.Mark.CiSuccess
                    ChecksState.pending -> StepperSegment.Mark.CiPending
                    ChecksState.failure -> StepperSegment.Mark.CiFailure
                    else -> null
                }
            stage == StepperStage.Review ->
                when (info.review) {
                    StepperReview.Reviewing -> StepperSegment.Mark.Reviewing
                    StepperReview.Changes -> StepperSegment.Mark.Changes
                    StepperReview.Approved -> StepperSegment.Mark.Approved
                    StepperReview.None, StepperReview.Error -> null
                }
            else -> null
        }

    /** What a screen reader says for the whole bar. */
    val description: List<Words> =
        when (info.terminal) {
            StepperTerminal.Merged -> listOf(words(R.string.activity_merged))
            StepperTerminal.Closed -> listOf(words(R.string.activity_closed))
            null ->
                listOf(words(R.string.activity_progress, words(label(info.reached)))) +
                    segments.mapNotNull { segment ->
                        segment.mark?.let {
                            val key =
                                if (segment.stage == StepperStage.Pr) R.string.activity_ci_status
                                else R.string.activity_review_status
                            words(key, words(it.text))
                        }
                    }
        }

    private fun label(stage: StepperStage): Int =
        when (stage) {
            StepperStage.Planning -> R.string.activity_stage_planning
            StepperStage.Implementing -> R.string.activity_stage_implementing
            StepperStage.Pr -> R.string.activity_stage_pr
            StepperStage.Review -> R.string.activity_stage_review
            StepperStage.Ready -> R.string.activity_stage_ready
        }
}
