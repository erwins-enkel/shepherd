package run.shepherd.android.queues

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.RecapVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionArchiveReason
import run.shepherd.android.herd.SessionOrigin

/** The finished sessions and what became of them (`DonePanelState.swift`). */
object DoneRules {
    /** Before this no session got a recap. */
    private const val RECAPS_SINCE = 1_781_423_073_000

    fun finishedAt(session: Session): Long = session.archivedAt ?: session.updatedAt

    /** As the web app writes how long ago something was (`formatAgo` in `format.ts`). */
    fun ago(millis: Long): String {
        val seconds = (millis / 1_000).coerceAtLeast(0)
        return when {
            seconds < 60 -> "${seconds}s"
            seconds < 3_600 -> "${seconds / 60}m"
            seconds < 86_400 -> "${seconds / 3_600}h"
            else -> "${seconds / 86_400}d"
        }
    }

    /** The server decides how far back the list goes. */
    fun sorted(sessions: List<Session>): List<Session> =
        sessions.sortedWith(compareByDescending(::finishedAt).thenBy { it.id })

    /** Those of the repositories at [paths] and of [origin]; none means all. */
    fun finished(sessions: List<Session>, paths: Set<String>, origin: SessionOrigin?): List<Session> =
        sorted(sessions).filter { (paths.isEmpty() || it.repoPath in paths) && (origin == null || SessionOrigin.of(it) == origin) }

    fun verdict(recap: Recap?): RecapVerdict? = recap?.takeIf { it.state == RecapState.ready }?.verdict

    /** What the row says below the name. */
    fun snippet(session: Session, recap: Recap?): String =
        if (recap?.state == RecapState.ready) recap.headline else session.name.ifEmpty { session.prompt }

    /** Why there is nothing to read. Null when there is, or when the recap says so itself. */
    @StringRes
    fun missing(session: Session, recap: Recap?): Int? =
        when {
            recap?.state == RecapState.empty -> R.string.recap_empty_legacy
            recap != null -> null
            finishedAt(session) < RECAPS_SINCE -> R.string.recap_predates_feature
            else -> R.string.recap_unavailable
        }

    @StringRes
    fun archiveReason(reason: SessionArchiveReason?): Int =
        when (reason) {
            SessionArchiveReason.`operator` -> R.string.done_recap_archive_operator
            SessionArchiveReason.merged -> R.string.done_recap_archive_merged
            SessionArchiveReason.drain -> R.string.done_recap_archive_drain
            SessionArchiveReason.relaunch -> R.string.done_recap_archive_relaunch
            SessionArchiveReason.stale -> R.string.done_recap_archive_stale
            SessionArchiveReason.unknown_default_open_api,
            null -> R.string.done_recap_archive_unknown
        }

    /** Why a session didn't come back, by the server's code for it. */
    @StringRes
    fun restoreFailure(code: String?): Int =
        when (code) {
            "in_progress" -> R.string.restore_in_progress
            "not_archived" -> R.string.restore_not_archived
            "cannot_restore" -> R.string.restore_cannot
            "branch_gone" -> R.string.restore_branch_gone
            "branch_in_use" -> R.string.restore_branch_in_use
            else -> R.string.restore_failed
        }
}

/** Something counts only with a second tap within [window] milliseconds. */
class SecondTap(private val window: Long) {
    private var until: Long? = null

    /** Whether this was the second one. */
    fun tap(now: Long): Boolean {
        val counts = until?.let { now < it } == true
        until = if (counts) null else now + window
        return counts
    }
}
