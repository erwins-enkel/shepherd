package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ClaudeShipSignal
import run.shepherd.android.api.models.PrState

/** The Claude Ship cases of `IOSSessionListPresentationTests.swift`. */
class ClaudeShipTest {
    private val watching = ClaudeShipSignal(stewardWatching = true)

    private fun pr(signal: ClaudeShipSignal?, state: PrState = PrState.`open`) = git(state).copy(claudeShip = signal)

    private fun rows(signal: ClaudeShipSignal) = ClaudeShip.explanation(signal, deferring = false).sections.first().text

    private fun bullets(vararg rows: Int) = rows.map { listOf(Words.Plain("•"), words(it)).joined(" ") }.joined("\n")

    @Test
    fun `Steward fixes only while the rule is on and it watches`() {
        assertTrue(ClaudeShip.deferring(pr(watching), stewardDefer = true))
        assertFalse(ClaudeShip.deferring(pr(watching), stewardDefer = false))
        assertFalse(ClaudeShip.deferring(pr(ClaudeShipSignal(stewardWatching = false)), stewardDefer = true))
        assertFalse(ClaudeShip.deferring(pr(watching, PrState.merged), stewardDefer = true))
        assertFalse(ClaudeShip.deferring(pr(null), stewardDefer = true))
    }

    @Test
    fun `waiting for approval comes before the fixes on the badge`() {
        val deferring = ClaudeShip.badge(pr(watching), deferring = true)
        assertEquals(words(R.string.claude_ship_badge_deferring) to Tint.Muted, deferring?.text to deferring?.tint)
        assertEquals(words(R.string.claude_ship_badge), ClaudeShip.badge(pr(watching))?.text)
        val waiting = ClaudeShip.badge(pr(watching.copy(approvals = ChecksState.pending)), deferring = true)
        assertEquals(words(R.string.claude_ship_badge_waiting) to Tint.Amber, waiting?.text to waiting?.tint)
        assertNull(ClaudeShip.badge(pr(null), deferring = true))
    }

    @Test
    fun `the explanation says what it is doing`() {
        assertEquals(
            bullets(
                R.string.tooltip_claude_ship_steward_idle,
                R.string.tooltip_claude_ship_review_running,
                R.string.tooltip_claude_ship_approvals_observe,
            ),
            rows(ClaudeShipSignal(false, codeReview = ChecksState.pending, approvals = ChecksState.none)),
        )
        assertEquals(
            bullets(
                R.string.tooltip_claude_ship_steward_watching,
                R.string.tooltip_claude_ship_review_failed,
                R.string.tooltip_claude_ship_approvals_waiting,
            ),
            rows(ClaudeShipSignal(true, codeReview = ChecksState.failure, approvals = ChecksState.failure)),
        )
        assertEquals(
            bullets(
                R.string.tooltip_claude_ship_steward_watching,
                R.string.tooltip_claude_ship_review_passed,
                R.string.tooltip_claude_ship_approvals_ok,
            ),
            rows(ClaudeShipSignal(true, codeReview = ChecksState.success, approvals = ChecksState.success)),
        )
        assertEquals(
            bullets(R.string.tooltip_claude_ship_steward_watching, R.string.tooltip_claude_ship_review_done),
            rows(ClaudeShipSignal(true, codeReview = ChecksState.none)),
        )
        assertEquals(bullets(R.string.tooltip_claude_ship_steward_watching), rows(watching))
    }

    @Test
    fun `the explanation names the paused steers only while Steward fixes`() {
        fun labels(deferring: Boolean) = ClaudeShip.explanation(watching, deferring).sections.map { it.label }
        val always = listOf(words(R.string.tooltip_claude_ship_doing), words(R.string.tooltip_claude_ship_shepherd))
        assertEquals(always, labels(deferring = false))
        assertEquals(always + words(R.string.tooltip_claude_ship_deferring), labels(deferring = true))
    }
}
