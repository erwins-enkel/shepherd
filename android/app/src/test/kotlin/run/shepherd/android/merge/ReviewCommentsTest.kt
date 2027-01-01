package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import run.shepherd.android.R
import run.shepherd.android.api.models.ReviewFeedbackItem
import run.shepherd.android.api.models.ReviewFeedbackItem.Kind
import run.shepherd.android.api.models.ReviewFeedbackItem.ReviewState
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

fun comment(id: String, kind: Kind = Kind.ic) =
    ReviewFeedbackItem(id, kind, "r1", false, "body", 1.0, ReviewFeedbackItem.Status.pending, null, null)

/** The naming cases of `IOSReviewFeedbackTests`. */
class ReviewCommentsTest {
    @Test
    fun `a comment says where it stands`() {
        val inline = comment("a", Kind.rc)
        assertEquals(Words.Plain("src/a.ts:7"), ReviewComments.where(inline.copy(path = "src/a.ts", line = 7)))
        assertEquals(Words.Plain("src/a.ts"), ReviewComments.where(inline.copy(path = "src/a.ts")))
        assertEquals(words(R.string.reviewfeedback_kind_inline), ReviewComments.where(inline))
        assertEquals(words(R.string.reviewfeedback_kind_comment), ReviewComments.where(comment("a")))
        val review = comment("a", Kind.review)
        assertEquals(words(R.string.reviewfeedback_kind_review), ReviewComments.where(review))
        assertEquals(
            words(R.string.reviewfeedback_state_changes_requested),
            ReviewComments.where(review.copy(reviewState = ReviewState.changes_requested)),
        )
    }

    @Test
    fun `every refusal of the server has its own words`() {
        val codes = listOf("not_running", "no_pr", "pr_closed", "nothing_pending", "busy", "failed")
        assertEquals(codes.size, codes.map(ReviewComments::refused).distinct().size)
        assertEquals(ReviewComments.refused("failed"), ReviewComments.refused("from-the-future"))
    }

    @Test
    fun `one comment is counted as one`() {
        assertEquals(words(R.string.reviewfeedback_badge_one), ReviewComments.count(1))
        assertEquals(words(R.string.reviewfeedback_badge_other, 3), ReviewComments.count(3))
    }
}
