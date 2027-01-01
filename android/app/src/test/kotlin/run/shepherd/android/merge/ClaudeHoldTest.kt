package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import run.shepherd.android.R
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.git
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** The merge waits of `IOSRepoSettingsTests.swift` and `IOSSessionListPresentationTests.swift`. */
class ClaudeHoldTest {
    private val pr = git().copy(number = 7)
    private val holds =
        mapOf(
            MergeWaitCode.code_review_pending to (R.string.automergebanner_code_review_pending to Tint.Muted),
            MergeWaitCode.code_review_failed to (R.string.automergebanner_code_review_failed to Tint.Amber),
            MergeWaitCode.steward_watching to (R.string.automergebanner_steward_watching to Tint.Muted),
            MergeWaitCode.steward_behind to (R.string.automergebanner_steward_behind to Tint.Amber),
        )

    @Test
    fun `only the waits for Claude are named, with their reason`() {
        for (code in MergeWaitCode.entries) {
            val expected =
                holds[code]?.let { (reason, tint) ->
                    ClaudeHold(listOf(words(R.string.automergebanner_tip_title), words(reason)).joined(" — "), tint)
                }
            assertEquals(expected, ClaudeHold.of(pr, code), "$code")
        }
        assertNull(ClaudeHold.of(pr, null))
    }

    @Test
    fun `without a card for an open pull request there is nothing to say`() {
        val wait = MergeWaitCode.code_review_pending
        assertNull(ClaudeHold.of(null, wait))
        assertNull(ClaudeHold.of(git(), wait), "no number, no card")
        assertNull(ClaudeHold.of(pr.copy(state = PrState.merged), wait))
    }
}
