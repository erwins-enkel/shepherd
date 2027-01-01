package run.shepherd.android.epics

import run.shepherd.android.R
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RemoteSettleReason
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.machines.Explanation

/**
 * The note on a session whose pull request is in its epic already (`IntegratedChildNote.swift`). For one on another
 * machine it also says how closing it there goes. The server does that by itself.
 */
data class IntegratedNote(
    val parent: Long,
    /** The machine it runs on; null for a session of the server itself. */
    val host: SessionHost? = null,
    /** Why it isn't closed on [host] yet; null when nothing is known to be open. */
    val settle: RemoteSettleReason? = null,
) {
    /** The operator has to do something. */
    val warns: Boolean
        get() =
            settle == RemoteSettleReason.held ||
                settle == RemoteSettleReason.not_merged_there ||
                settle == RemoteSettleReason.rejected ||
                settle == RemoteSettleReason.unsupported

    private val texts: Texts
        get() =
            when (settle) {
                RemoteSettleReason.offline -> Texts(R.string.integrated_offline_status, R.string.integrated_offline_happens, R.string.integrated_offline_todo)
                RemoteSettleReason.busy -> Texts(R.string.integrated_busy_status, R.string.integrated_busy_happens, R.string.integrated_busy_todo)
                RemoteSettleReason.held -> Texts(R.string.integrated_held_status, R.string.integrated_held_happens, R.string.integrated_held_todo)
                RemoteSettleReason.not_merged_there ->
                    Texts(R.string.integrated_not_merged_there_status, R.string.integrated_not_merged_there_happens, R.string.integrated_not_merged_there_todo)
                RemoteSettleReason.rejected -> Texts(R.string.integrated_rejected_status, R.string.integrated_rejected_happens, R.string.integrated_rejected_todo)
                RemoteSettleReason.unsupported ->
                    Texts(R.string.integrated_unsupported_status, R.string.integrated_unsupported_happens, R.string.integrated_unsupported_todo)
                RemoteSettleReason.failed -> Texts(R.string.integrated_failed_status, R.string.integrated_failed_happens, R.string.integrated_failed_todo)
                RemoteSettleReason.requested,
                // One this app doesn't know is on its way as well.
                RemoteSettleReason.unknown_default_open_api,
                null -> Texts(R.string.integrated_requested_status, R.string.integrated_requested_happens, R.string.integrated_requested_todo)
            }

    private class Texts(val status: Int, val happens: Int, val todo: Int)

    val label: Words
        get() =
            if (host == null) words(R.string.integrated_chip, parent)
            else words(R.string.integrated_chip_remote, parent, host.name, words(texts.status))

    val explanation: Explanation
        get() {
            fun of(summary: Words, happens: Words, todo: Words) =
                Explanation(
                    words(R.string.integrated_tip_title, parent),
                    summary,
                    listOf(
                        Explanation.Section(words(R.string.integrated_tip_happens), happens),
                        Explanation.Section(words(R.string.integrated_tip_todo), todo),
                    ),
                )
            return if (host == null)
                of(words(R.string.integrated_tip_summary_local), words(R.string.integrated_local_happens), words(R.string.integrated_local_todo))
            else
                of(
                    words(R.string.integrated_tip_summary_remote, host.name),
                    words(texts.happens, host.name),
                    // Not each of them names the machine; the others ignore it.
                    words(texts.todo, host.name),
                )
        }

    companion object {
        /** Only the very pull request the epic took in counts, not one that was merged elsewhere. */
        fun isIntegrated(child: EpicChild?, git: GitState?): Boolean {
            val number = child?.integratedPrNumber ?: return false
            return git?.state == PrState.merged && git.number == number
        }
    }
}

/** A session still to be closed on another machine, as a repository's drain reports it. It outlives the epic. */
data class PendingSettle(
    val issue: Long,
    val parent: Long,
    val host: SessionHost,
    val session: String,
    val reason: RemoteSettleReason,
    /** The server's checkout of the repository. */
    val repo: String,
) {
    /** Two machines may have a session of the same id. */
    val key: Pair<String, String>
        get() = host.instanceId to session

    val note: IntegratedNote
        get() = IntegratedNote(parent, host, reason)

    val description: Words
        get() = words(R.string.integrated_pending_row_aria, issue, host.name)

    companion object {
        /** Each session once. A server that is too old reports none. */
        fun all(drain: Collection<DrainStatus>): List<PendingSettle> =
            drain
                .flatMap { status ->
                    status.remoteSettle.orEmpty().map {
                        PendingSettle(it.issueNumber, it.parentIssueNumber, it.host, it.sessionId, it.reason, status.repoPath)
                    }
                }
                .distinctBy { it.key }

        /** What the epic says about a listed session, completed by what the drain knows, or that alone. */
        fun note(grouped: IntegratedNote?, open: PendingSettle?): IntegratedNote? =
            if (open == null) grouped
            else IntegratedNote(grouped?.parent ?: open.parent, grouped?.host ?: open.host, grouped?.settle ?: open.reason)
    }
}
