package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.api.models.ReviewFeedbackItem
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** How the comments on a pull request are named and refused (`IOSReviewFeedback.swift`). */
object ReviewComments {
    /** What the server takes at once. */
    const val BATCH = 200

    fun count(count: Int): Words =
        if (count == 1) words(R.string.reviewfeedback_badge_one) else words(R.string.reviewfeedback_badge_other, count)

    /** Where the comment stands: the file and line, or what it is. */
    fun where(item: ReviewFeedbackItem): Words =
        when (item.kind) {
            ReviewFeedbackItem.Kind.rc -> {
                val path = item.path?.ifEmpty { null }
                if (path == null) words(R.string.reviewfeedback_kind_inline)
                else Words.Plain(item.line?.let { "$path:$it" } ?: path)
            }
            ReviewFeedbackItem.Kind.ic -> words(R.string.reviewfeedback_kind_comment)
            else ->
                when (item.reviewState) {
                    ReviewFeedbackItem.ReviewState.approved -> words(R.string.reviewfeedback_state_approved)
                    ReviewFeedbackItem.ReviewState.changes_requested ->
                        words(R.string.reviewfeedback_state_changes_requested)
                    ReviewFeedbackItem.ReviewState.commented -> words(R.string.reviewfeedback_state_commented)
                    else -> words(R.string.reviewfeedback_kind_review)
                }
        }

    fun refused(code: String?): Words =
        words(
            when (code) {
                "not_running" -> R.string.reviewfeedback_not_running
                "no_pr" -> R.string.reviewfeedback_refused_no_pr
                "pr_closed" -> R.string.reviewfeedback_refused_pr_closed
                "nothing_pending" -> R.string.reviewfeedback_refused_nothing_pending
                "busy" -> R.string.reviewfeedback_refused_busy
                else -> R.string.reviewfeedback_failed
            }
        )
}
