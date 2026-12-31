package run.shepherd.android.chat

import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID
import kotlinx.serialization.Serializable
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.AgentMessage

/** The transcript as conversation rows. Ported from `ChatTimeline.swift`; [Kind.Compaction] is from the web app. */
object ChatTimeline {
    enum class Kind { Assistant, User, Steer, Event, Compaction, Tools }

    data class Entry(
        val kind: Kind,
        val text: String,
        val ts: Long,
        /** Which steer Shepherd typed. */
        val steer: String? = null,
        /** The session's prompt. */
        val initial: Boolean = false,
    )

    /** One message, or a run of tool calls between two messages. */
    data class Row(
        /** Stays the same while the conversation grows. */
        val id: String,
        val kind: Kind,
        val ts: Long,
        val entry: Entry? = null,
        val calls: List<ActivityEntry> = emptyList(),
    )

    /** [time] is null when the row above shows the same minute. [turn] starts a new turn of the operator's. */
    data class Mark(val time: String?, val turn: Boolean)

    /** A message on its way: sent, but not in the transcript yet. */
    @Serializable
    data class Pending(
        val text: String,
        /** When it left, by this phone's clock. */
        val at: Long,
        /** The newest transcript stamp at that time; null when no transcript had loaded. */
        val after: Long? = null,
        /** The stamp of the row that turned out to be this message. */
        val echoTs: Long? = null,
        val id: String = UUID.randomUUID().toString(),
    )

    /** [before] holds, per row, the sends above it; [tail] those below every row. */
    data class Slots(val before: List<List<Pending>>, val tail: List<Pending>)

    private val harnessTags =
        setOf(
            "task-notification",
            "command-name",
            "command-message",
            "command-args",
            "local-command-stdout",
            "local-command-stderr",
            "local-command-caveat",
            "bash-input",
            "bash-stdout",
            "bash-stderr",
            "system-reminder",
            "user-prompt-submit-hook",
        )
    private val pasted = Regex("""<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?</pasted_content(?: id="\1")?>""")
    private val fenceMarker = Regex("""^⟦/?UNTRUSTED:[^⟧⟦\n]*⟧[ \t]*(?:\n|$)""", RegexOption.MULTILINE)
    private val leadingTag = Regex("""^<([a-z][a-z0-9-]*)>""")
    private val compactionPreamble =
        Regex(
            """^(?:<artifact-content-authored-by-others/>\n[^\n]*\n+)?""" +
                """This session is being continued from a previous conversation[^\n]*\n+""" +
                """(?:<system-reminder>[\s\S]*?</system-reminder>\s*)?(?:Summary:[ \t]*(?:\n+|$))?"""
        )

    /** Phone and server clocks may disagree this much. */
    private const val SKEW_MS = 60_000

    fun unwrapPasted(text: String): String = pasted.replace(text) { it.groupValues[2] }.trim()

    fun stripFenceMarkers(text: String): String = fenceMarker.replace(text, "").trim()

    fun entries(messages: List<AgentMessage>): List<Entry> = messages.mapNotNull(::entry)

    /** Null for harness traffic that nobody wrote. */
    private fun entry(message: AgentMessage): Entry? {
        if (message.role == AgentMessage.Role.assistant) return Entry(Kind.Assistant, message.text, message.ts)
        if (message.compaction == true) {
            val summary = compactionPreamble.replaceFirst(message.text, "").trim().ifEmpty { message.text }
            return Entry(Kind.Compaction, summary, message.ts)
        }
        val body = unwrapPasted(message.text)
        if (!message.steer.isNullOrEmpty()) return Entry(Kind.Steer, body, message.ts, steer = message.steer)
        val tag = leadingTag.find(body)?.groupValues?.get(1)
        if (tag !in harnessTags) {
            val initial = message.initial == true
            return Entry(Kind.User, if (initial) stripFenceMarkers(body) else body, message.ts, initial = initial)
        }
        val command = tagText(body, "command-name")
        if (!command.isNullOrEmpty()) {
            val arguments = tagText(body, "command-args").orEmpty()
            return Entry(Kind.User, "$command $arguments".trim(), message.ts)
        }
        val summary = if (tag == "task-notification") tagText(body, "summary") else null
        return if (summary.isNullOrEmpty()) null else Entry(Kind.Event, summary, message.ts)
    }

    private fun tagText(text: String, tag: String): String? =
        Regex("<$tag>([\\s\\S]*?)</$tag>").find(text)?.groupValues?.get(1)?.trim()

    /** [tools] come oldest first. At equal stamps the message goes first; unstamped ones keep their place. */
    fun rows(entries: List<Entry>, tools: List<ActivityEntry> = emptyList()): List<Row> {
        val rows = mutableListOf<Row>()
        val seen = mutableMapOf<String, Int>()
        fun key(base: String): String {
            val number = seen.getOrDefault(base, 0)
            seen[base] = number + 1
            return "$base:$number"
        }
        fun add(call: ActivityEntry) {
            val last = rows.lastOrNull()
            if (last?.kind == Kind.Tools) rows[rows.lastIndex] = last.copy(calls = last.calls + call)
            else rows += Row(key("tools:${call.ts}"), Kind.Tools, call.ts, calls = listOf(call))
        }
        var next = 0
        for (entry in entries) {
            while (entry.ts > 0 && next < tools.size && tools[next].ts < entry.ts) add(tools[next++])
            rows += Row(key("${entry.kind}:${entry.ts}"), entry.kind, entry.ts, entry)
        }
        while (next < tools.size) add(tools[next++])
        return rows
    }

    fun ledger(rows: List<Row>, zone: ZoneId = ZoneId.systemDefault()): List<Mark> {
        val format = DateTimeFormatter.ofPattern("HH:mm").withZone(zone)
        var shown: String? = null
        return rows.mapIndexed { index, row ->
            val turn = index > 0 && (row.kind == Kind.User || row.kind == Kind.Steer)
            val label = if (row.ts > 0) format.format(Instant.ofEpochMilli(row.ts)) else null
            val time = label?.takeIf { turn || it != shown }
            if (time != null) shown = time
            Mark(time, turn)
        }
    }

    /**
     * Where sends without a row go: above the first row written after them, which may be the answer.
     * Only transcript stamps are compared, so this phone's clock never decides the order.
     */
    fun waitingSlots(rows: List<Row>, waiting: List<Pending>): Slots {
        val before = List(rows.size) { mutableListOf<Pending>() }
        val tail = mutableListOf<Pending>()
        for (send in waiting) {
            val index = send.after?.let { after -> rows.indexOfFirst { it.ts > after } } ?: -1
            (if (index < 0) tail else before[index]) += send
        }
        return Slots(before, tail)
    }

    private fun Entry.says(text: String) = (kind == Kind.User || kind == Kind.Steer) && this.text.trim() == text.trim()

    /** Each row settles one send. A settled send stays so when its row leaves the window. */
    fun settle(pending: List<Pending>, entries: List<Entry>): List<Pending> {
        val used = mutableSetOf<Int>()
        return pending.map { send ->
            val index =
                entries.indices.firstOrNull { index ->
                    val entry = entries[index]
                    index !in used &&
                        entry.says(send.text) &&
                        if (send.echoTs == null) entry.ts >= send.at - SKEW_MS else entry.ts == send.echoTs
                } ?: return@map send
            used += index
            if (send.echoTs == null) send.copy(echoTs = entries[index].ts) else send
        }
    }

    /**
     * Whether a send without a confirmation did arrive. Stricter than [settle], since the draft depends
     * on it: the row must be newer than everything seen before and belong to none of the [settled] sends.
     */
    fun arrived(send: Pending, entries: List<Entry>, settled: List<Pending>): Boolean {
        val after = send.after ?: return false
        return entries.any { entry -> entry.says(send.text) && entry.ts > after && settled.none { it.echoTs == entry.ts } }
    }
}
