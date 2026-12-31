package run.shepherd.android.chat

import java.time.ZoneOffset
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.ActivityStatus
import run.shepherd.android.api.models.AgentMessage
import run.shepherd.android.chat.ChatTimeline.Entry
import run.shepherd.android.chat.ChatTimeline.Kind
import run.shepherd.android.chat.ChatTimeline.Pending

fun user(text: String, ts: Long = 1_000, steer: String? = null, initial: Boolean? = null) =
    AgentMessage(AgentMessage.Role.user, text, ts, steer, initial)

fun agent(text: String, ts: Long = 1_000) = AgentMessage(AgentMessage.Role.assistant, text, ts)

fun tool(ts: Long) = ActivityEntry(ts, "Bash", "swift build", ActivityStatus.ok)

/** The cases of `ChatTimelineTests.swift`. */
class ChatTimelineTest {
    private fun entry(kind: Kind, ts: Long) = Entry(kind, "text", ts)

    private fun List<List<Pending>>.texts() = map { sends -> sends.map { it.text } }

    @Test
    fun `paste wrappers go and unknown steers stay steers`() {
        val wrapped = "\n<pasted_content id=\"a1\">\nline one\nline two\n</pasted_content id=\"a1\">\n"
        val entries = ChatTimeline.entries(listOf(user(wrapped), user(wrapped, steer = "future-steer")))
        assertEquals(listOf("line one\nline two", "line one\nline two"), entries.map { it.text })
        assertEquals(listOf(Kind.User, Kind.Steer), entries.map { it.kind })
        assertEquals("future-steer", entries.last().steer)
        assertEquals("x", ChatTimeline.unwrapPasted("<pasted_content id=\"a\">\nx\n</pasted_content>"))
        val unmatched = "<pasted_content id=\"a\">\nx\n</pasted_content id=\"b\">"
        assertEquals(unmatched, ChatTimeline.unwrapPasted(unmatched))
    }

    @Test
    fun `only the initial prompt loses whole fence lines`() {
        val prompt = "Fix\n⟦UNTRUSTED:issue:ab12⟧\n## Problem\n⟦/UNTRUSTED:issue:ab12⟧"
        val entries = ChatTimeline.entries(listOf(user(prompt, initial = true), user(prompt)))
        assertEquals("Fix\n## Problem", entries.first().text)
        assertTrue(entries.first().initial)
        assertEquals(prompt, entries.last().text)
        assertEquals(
            "a ⟦UNTRUSTED:x:1⟧ b\nc",
            ChatTimeline.stripFenceMarkers("a ⟦UNTRUSTED:x:1⟧ b\n⟦/UNTRUSTED:x:1⟧ \nc"),
        )
    }

    @Test
    fun `harness traffic hides, commands and events show`() {
        val entries =
            ChatTimeline.entries(
                listOf(
                    user("<local-command-stdout>hidden</local-command-stdout>"),
                    user("<system-reminder>hidden</system-reminder>"),
                    user("<task-notification><summary>Background work finished</summary></task-notification>"),
                    user("<task-notification><task-id>x</task-id></task-notification>"),
                    user(
                        "<command-message>design</command-message><command-name>/design</command-name>" +
                            "<command-args>B bitte</command-args>"
                    ),
                    user("<command-name>/clear</command-name>"),
                    user("<div>operator text"),
                    agent("<system-reminder>agent prose</system-reminder>"),
                )
            )
        assertEquals(listOf(Kind.Event, Kind.User, Kind.User, Kind.User, Kind.Assistant), entries.map { it.kind })
        assertEquals(
            listOf(
                "Background work finished",
                "/design B bitte",
                "/clear",
                "<div>operator text",
                "<system-reminder>agent prose</system-reminder>",
            ),
            entries.map { it.text },
        )
    }

    @Test
    fun `a compaction summary is nobody's message`() {
        val preamble = "This session is being continued from a previous conversation that ran out.\n\nSummary:\n"
        val entries =
            ChatTimeline.entries(listOf(preamble + "1. Did it", "Other form").map { user(it).copy(compaction = true) })
        assertEquals(listOf(Kind.Compaction, Kind.Compaction), entries.map { it.kind })
        assertEquals(listOf("1. Did it", "Other form"), entries.map { it.text })
    }

    @Test
    fun `tool runs go between messages and follow at equal stamps`() {
        val rows =
            ChatTimeline.rows(
                listOf(entry(Kind.User, 10), entry(Kind.Assistant, 50)),
                listOf(tool(5), tool(20), tool(30), tool(60)),
            )
        assertEquals(listOf(Kind.Tools, Kind.User, Kind.Tools, Kind.Assistant, Kind.Tools), rows.map { it.kind })
        assertEquals(listOf(20L, 30L), rows[2].calls.map { it.ts })
        assertEquals(
            listOf(Kind.Assistant, Kind.Tools),
            ChatTimeline.rows(listOf(entry(Kind.Assistant, 10)), listOf(tool(10))).map { it.kind },
        )
        assertEquals(
            listOf(Kind.User, Kind.Tools, Kind.Assistant),
            ChatTimeline.rows(listOf(entry(Kind.User, 0), entry(Kind.Assistant, 40)), listOf(tool(20))).map { it.kind },
        )
    }

    @Test
    fun `ids survive appends and tell equal stamps apart`() {
        val before = ChatTimeline.rows(listOf(entry(Kind.User, 10)), listOf(tool(20)))
        val after =
            ChatTimeline.rows(listOf(entry(Kind.User, 10), entry(Kind.Assistant, 40)), listOf(tool(20), tool(30)))
        assertEquals(before.map { it.id }, after.take(2).map { it.id })
        val same = ChatTimeline.rows(listOf(entry(Kind.User, 1), entry(Kind.User, 1)))
        assertEquals(2, same.map { it.id }.toSet().size)
    }

    @Test
    fun `the time shows once a minute and at every turn`() {
        val rows =
            ChatTimeline.rows(
                listOf(
                    entry(Kind.User, 60_000),
                    entry(Kind.Assistant, 61_000),
                    entry(Kind.Event, 62_000),
                    entry(Kind.Steer, 63_000),
                    entry(Kind.Assistant, 120_000),
                    entry(Kind.Assistant, 0),
                    entry(Kind.User, 121_000),
                )
            )
        val marks = ChatTimeline.ledger(rows, ZoneOffset.UTC)
        assertEquals(listOf("00:01", null, null, "00:01", "00:02", null, "00:02"), marks.map { it.time })
        assertEquals(listOf(false, false, false, true, false, false, true), marks.map { it.turn })
    }

    @Test
    fun `an echo may be a minute early and stays settled beyond the window`() {
        val sent = listOf(Pending("yes", at = 100_000))
        assertNull(ChatTimeline.settle(sent, listOf(Entry(Kind.User, "yes", 30_000))).single().echoTs)
        val settled = ChatTimeline.settle(sent, listOf(Entry(Kind.Steer, " yes ", 95_000, steer = "go")))
        assertEquals(95_000, settled.single().echoTs)
        assertEquals(95_000, ChatTimeline.settle(settled, emptyList()).single().echoTs)
    }

    @Test
    fun `waiting sends sit above the first row written after them`() {
        val rows =
            ChatTimeline.rows(
                listOf(
                    entry(Kind.Assistant, 10),
                    entry(Kind.User, 20),
                    entry(Kind.Assistant, 0),
                    entry(Kind.Assistant, 30),
                )
            )
        // The phone's clock (`at`) is far off; only transcript stamps decide.
        val slots =
            ChatTimeline.waitingSlots(rows, listOf(Pending("a", at = 999_999, after = 10), Pending("b", at = 1, after = 20)))
        assertEquals(listOf(emptyList(), listOf("a"), emptyList(), listOf("b")), slots.before.texts())
        assertTrue(slots.tail.isEmpty())
    }

    @Test
    fun `waiting sends stay last without newer rows or a transcript`() {
        val rows =
            ChatTimeline.rows(listOf(entry(Kind.Assistant, 10), entry(Kind.Assistant, 0), entry(Kind.Assistant, 30)))
        val slots =
            ChatTimeline.waitingSlots(rows, listOf(Pending("a", 0, after = 30), Pending("b", 0), Pending("c", 0, after = 10)))
        assertEquals(listOf(emptyList(), emptyList(), listOf("c")), slots.before.texts())
        assertEquals(listOf("a", "b"), slots.tail.map { it.text })
        val empty = ChatTimeline.waitingSlots(emptyList(), listOf(Pending("a", 0, after = 0)))
        assertEquals(listOf("a"), empty.tail.map { it.text })
        assertEquals(listOf("a"), ChatTimeline.waitingSlots(rows, listOf(Pending("a", 0, after = 0))).before.texts().first())
    }

    @Test
    fun `repeated sends need an echo each`() {
        val sends = listOf(Pending("yes", at = 100_000), Pending("yes", at = 101_000))
        val echo = Entry(Kind.User, "yes", 101_000)
        val settled = ChatTimeline.settle(sends, listOf(echo))
        assertEquals(1, settled.count { it.echoTs != null })
        assertEquals(1, ChatTimeline.settle(settled, listOf(echo)).count { it.echoTs != null })
        val both = ChatTimeline.settle(settled, listOf(echo, Entry(Kind.User, "yes", 102_000)))
        assertTrue(both.all { it.echoTs != null })
    }

    @Test
    fun `an unconfirmed send arrived only with a newer row of its own`() {
        val send = Pending("yes", at = 100_000, after = 90_000)
        val row = Entry(Kind.User, "yes", 101_000)
        assertTrue(ChatTimeline.arrived(send, listOf(row), emptyList()))
        assertFalse(ChatTimeline.arrived(send, listOf(row.copy(ts = 90_000)), emptyList()))
        assertFalse(ChatTimeline.arrived(send, listOf(row.copy(text = "no")), emptyList()))
        assertFalse(ChatTimeline.arrived(send, listOf(row), listOf(send.copy(echoTs = 101_000))))
        assertFalse(ChatTimeline.arrived(send.copy(after = null), listOf(row), emptyList()))
    }
}
