package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ClaudeShipSignal
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.machines.Explanation

/** Claude Ship on an open pull request (`ClaudeShipCopy.swift`). Older servers don't report it. */
object ClaudeShip {
    fun signal(git: GitState?): ClaudeShipSignal? = git?.takeIf { it.state == PrState.`open` }?.claudeShip

    /** Its approval waits for a person. The check fails until someone approves. */
    private fun waiting(signal: ClaudeShipSignal): Boolean =
        signal.approvals == ChecksState.pending || signal.approvals == ChecksState.failure

    /** Shepherd leaves rebases and CI fixes to PR Steward while that watches. [stewardDefer]: the repository's rule. */
    fun deferring(git: GitState?, stewardDefer: Boolean): Boolean = stewardDefer && signal(git)?.stewardWatching == true

    /** Amber while its approval waits for a person, never red: nothing is broken. */
    fun badge(git: GitState?, deferring: Boolean = false): SessionBadge? {
        val signal = signal(git) ?: return null
        return when {
            waiting(signal) -> SessionBadge("claude-ship", words(R.string.claude_ship_badge_waiting), Tint.Amber)
            deferring -> SessionBadge("claude-ship", words(R.string.claude_ship_badge_deferring), Tint.Muted)
            else -> SessionBadge("claude-ship", words(R.string.claude_ship_badge), Tint.Muted)
        }
    }

    fun explanation(signal: ClaudeShipSignal, deferring: Boolean): Explanation {
        fun section(label: Int, text: Words) = Explanation.Section(words(label), text)
        val doing =
            listOfNotNull(
                if (signal.stewardWatching) R.string.tooltip_claude_ship_steward_watching
                else R.string.tooltip_claude_ship_steward_idle,
                signal.codeReview?.let(::review),
                signal.approvals?.let { approvals(signal) },
            )
        return Explanation(
            words(R.string.tooltip_claude_ship_title),
            words(R.string.tooltip_claude_ship_summary),
            listOfNotNull(
                section(
                    R.string.tooltip_claude_ship_doing,
                    doing.map { listOf(Words.Plain("•"), words(it)).joined(" ") }.joined("\n"),
                ),
                section(R.string.tooltip_claude_ship_shepherd, words(R.string.tooltip_claude_ship_shepherd_body)),
                if (deferring) section(R.string.tooltip_claude_ship_deferring, words(R.string.tooltip_claude_ship_deferring_body))
                else null,
            ),
        )
    }

    private fun review(state: ChecksState): Int =
        when (state) {
            ChecksState.pending -> R.string.tooltip_claude_ship_review_running
            ChecksState.success -> R.string.tooltip_claude_ship_review_passed
            ChecksState.failure -> R.string.tooltip_claude_ship_review_failed
            else -> R.string.tooltip_claude_ship_review_done
        }

    private fun approvals(signal: ClaudeShipSignal): Int =
        when {
            waiting(signal) -> R.string.tooltip_claude_ship_approvals_waiting
            signal.approvals == ChecksState.success -> R.string.tooltip_claude_ship_approvals_ok
            else -> R.string.tooltip_claude_ship_approvals_observe
        }
}
