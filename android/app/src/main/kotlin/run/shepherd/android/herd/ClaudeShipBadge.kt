package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState

/** Claude Ship on an open pull request (`ClaudeShipCopy.swift`). Older servers don't report it. */
object ClaudeShipBadge {
    /** Amber while its approval waits for a person, never red: nothing is broken. */
    fun of(git: GitState?): SessionBadge? {
        val signal = git?.takeIf { it.state == PrState.`open` }?.claudeShip ?: return null
        // The check fails until someone approves.
        val waiting = signal.approvals == ChecksState.pending || signal.approvals == ChecksState.failure
        return if (waiting) SessionBadge("claude-ship", words(R.string.claude_ship_badge_waiting), Tint.Amber)
        else SessionBadge("claude-ship", words(R.string.claude_ship_badge), Tint.Muted)
    }
}
