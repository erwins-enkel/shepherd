package run.shepherd.android.herd

import java.util.Locale
import run.shepherd.android.api.models.SubagentEntry

/** One agent that the session's agent started (`IOSSubagentSection.swift`). */
data class SubagentRow(
    val id: String,
    val title: String,
    /** Null when it is the [title] already. */
    val type: String?,
    val startedAt: Long,
    /** Null while it works. */
    val endedAt: Long?,
) {
    fun duration(now: Long): String = format((endedAt ?: now) - startedAt)

    companion object {
        /** Those at work first, each in the server's order. */
        fun of(entries: List<SubagentEntry>): List<SubagentRow> =
            entries
                .map {
                    val name = it.description?.trim().orEmpty()
                    SubagentRow(it.agentId, name.ifEmpty { it.agentType }, it.agentType.takeIf { name.isNotEmpty() }, it.startedAt, it.endedAt)
                }
                .sortedBy { it.endedAt != null }

        /** A clock that runs behind makes no negative time. */
        private fun format(millis: Long): String {
            val total = (millis / 1000).coerceAtLeast(0)
            val (hours, minutes, seconds) = Triple(total / 3600, total / 60 % 60, total % 60)
            return if (hours > 0) "%d:%02d:%02d".format(Locale.ROOT, hours, minutes, seconds)
            else "%d:%02d".format(Locale.ROOT, minutes, seconds)
        }
    }
}
