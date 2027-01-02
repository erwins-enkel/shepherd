package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** What goes on around the pull request, one thing at a time, above the conversation (`ProgressStripRules.swift`). */
sealed interface ProgressStrip {
    /** [watch]: the result doesn't go to the agent. */
    data class Review(val watch: Boolean) : ProgressStrip

    data class Ci(val number: Long?) : ProgressStrip

    /** Shepherd merges by itself and still waits for something. [yours]: for the operator. */
    data class AutoMerge(val code: MergeWaitCode, val yours: Boolean) : ProgressStrip

    fun text(head: String?, handedBack: Boolean): Words =
        when (this) {
            is Review -> words(if (watch) R.string.reviewbanner_watch else R.string.reviewbanner_calm)
            is Ci -> listOfNotNull(words(R.string.cibanner_running_bare), number?.let { words(R.string.cibanner_pr, it) }).joined(" · ")
            is AutoMerge ->
                listOfNotNull(
                        words(if (yours) R.string.automergebanner_operator_lead else R.string.automergebanner_shepherd_lead),
                        if (handedBack) words(R.string.automergebanner_handed_back) else reason(head),
                    )
                    .joined(" — ")
        }

    companion object {
        /** Only the operator can clear these. */
        val operators =
            setOf(
                MergeWaitCode.critic_error,
                MergeWaitCode.rebase_cap,
                MergeWaitCode.merge_backoff,
                MergeWaitCode.manual_steps,
                MergeWaitCode.stacked,
                MergeWaitCode.migrations,
                MergeWaitCode.protected_paths,
                MergeWaitCode.signoff,
                MergeWaitCode.protection_blocked,
                MergeWaitCode.approval_pending,
                MergeWaitCode.steward_behind,
                MergeWaitCode.no_ci,
                MergeWaitCode.checks_absent,
            )

        /** A review comes first, then [pulseShown], which has a place of its own, then CI, then the merge. */
        fun of(
            git: GitState?,
            criticRunning: Boolean,
            planReviewRunning: Boolean,
            verdict: ReviewVerdict?,
            /** Findings go to the agent by themselves. */
            autoAddress: Boolean,
            pulseShown: Boolean,
            wait: MergeWaitCode?,
            handedBack: Boolean,
        ): ProgressStrip? =
            when {
                planReviewRunning -> Review(watch = false)
                criticRunning -> Review(watch = !autoAddress || (verdict != null && verdict.addressRound >= verdict.addressCap))
                pulseShown -> null
                git?.state == PrState.`open` && git.checks == ChecksState.pending -> Ci(git.number)
                wait == null -> null
                // The merge card says it.
                !handedBack && ClaudeHold.of(git, wait) != null -> null
                else -> AutoMerge(wait, handedBack || if (wait == MergeWaitCode.changes_requested) !autoAddress else wait in operators)
            }

        /** What the merge waits for, when it is for the operator to clear. */
        fun operatorReason(code: MergeWaitCode): Words? = AutoMerge(code, yours = true).reason(null)

        fun waitOf(session: String, automation: Collection<AutoMergeStatus>): MergeWaitCode? =
            automation.firstNotNullOfOrNull { status -> status.waiting?.firstOrNull { it.sessionId == session } }?.code
    }
}

private fun ProgressStrip.AutoMerge.reason(head: String?): Words? =
    when (code) {
        MergeWaitCode.critic_pending -> words(R.string.automergebanner_critic_pending, head.orEmpty().take(7))
        MergeWaitCode.changes_requested -> words(if (yours) R.string.automergebanner_changes_manual else R.string.automergebanner_changes_auto)
        MergeWaitCode.merge_backoff -> words(R.string.automergebanner_merge_backoff)
        MergeWaitCode.conflict -> words(R.string.automergebanner_conflict)
        MergeWaitCode.checks_pending -> words(R.string.automergebanner_checks_pending)
        MergeWaitCode.checks_failed -> words(R.string.automergebanner_checks_failed)
        MergeWaitCode.not_mergeable -> words(R.string.automergebanner_not_mergeable)
        MergeWaitCode.protection_blocked -> words(R.string.automergebanner_protection_blocked)
        MergeWaitCode.approval_pending -> words(R.string.automergebanner_approval_pending)
        MergeWaitCode.code_review_pending -> words(R.string.automergebanner_code_review_pending)
        MergeWaitCode.code_review_failed -> words(R.string.automergebanner_code_review_failed)
        MergeWaitCode.steward_watching -> words(R.string.automergebanner_steward_watching)
        MergeWaitCode.steward_behind -> words(R.string.automergebanner_steward_behind)
        MergeWaitCode.behind -> words(R.string.automergebanner_behind)
        MergeWaitCode.rebase_cap -> words(R.string.automergebanner_rebase_cap)
        MergeWaitCode.signoff -> words(R.string.automergebanner_signoff)
        MergeWaitCode.critic_error -> words(R.string.automergebanner_critic_error)
        MergeWaitCode.stacked -> words(R.string.automergebanner_stacked)
        MergeWaitCode.manual_steps -> words(R.string.automergebanner_manual_steps)
        MergeWaitCode.migrations -> words(R.string.automergebanner_migrations)
        MergeWaitCode.protected_paths -> words(R.string.automergebanner_protected_paths)
        MergeWaitCode.no_ci -> words(R.string.automergebanner_no_ci)
        MergeWaitCode.checks_absent -> words(R.string.automergebanner_checks_absent)
        MergeWaitCode.queued -> words(R.string.automergebanner_queued)
        MergeWaitCode.unknown_default_open_api -> null
    }
