package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/**
 * Shepherd's own merge waits for Claude Code Review or PR Steward, which the merge card says
 * (`IOSClaudeReviewSettings.mergeWait` and `ClaudeShipCopy.mergeWait`).
 */
data class ClaudeHold(val text: Words, val tint: Tint) {
    companion object {
        /** Null for every other wait, and where no card shows an open pull request. */
        fun of(git: GitState?, wait: MergeWaitCode?): ClaudeHold? {
            if (git?.state != PrState.`open` || !MergeRowRules.visible(git)) return null
            return when (wait) {
                MergeWaitCode.code_review_pending -> hold(R.string.automergebanner_code_review_pending, Tint.Muted)
                MergeWaitCode.code_review_failed -> hold(R.string.automergebanner_code_review_failed, Tint.Amber)
                MergeWaitCode.steward_watching -> hold(R.string.automergebanner_steward_watching, Tint.Muted)
                // Nobody updates the branch by itself.
                MergeWaitCode.steward_behind -> hold(R.string.automergebanner_steward_behind, Tint.Amber)
                else -> null
            }
        }

        private fun hold(reason: Int, tint: Tint) =
            ClaudeHold(listOf(words(R.string.automergebanner_tip_title), words(reason)).joined(" — "), tint)
    }
}
