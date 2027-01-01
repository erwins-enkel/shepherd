package run.shepherd.android.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.ActivityStatus
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.server.MachineProblem
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** The polling and sending cases of `IOSChatTests.swift`, and what Android adds to them. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionChatTest : ChatTestCase() {
    @Test
    fun `reads every 2 seconds while working, else every 8, and at once on a change`() = runTest {
        val poll = launch { chat().poll(status) }
        runCurrent()
        assertEquals(1, reads)
        advanceTimeBy(7_999)
        assertEquals(1, reads)
        advanceTimeBy(2)
        assertEquals(2, reads)
        status.value = SessionStatus.running
        runCurrent()
        assertEquals(3, reads)
        advanceTimeBy(6_001)
        assertEquals(6, reads)
        poll.cancel()
        advanceTimeBy(60_000)
        assertEquals(6, reads)
    }

    @Test
    fun `an answer after leaving is dropped`() = runTest {
        val chat = chat()
        val late = CompletableDeferred<SessionMessages>()
        answer = { late.await() }
        val poll = launch { chat.poll(status) }
        runCurrent()
        poll.cancel()
        late.complete(messages(agent("late")))
        runCurrent()
        assertEquals(ChatState(), chat.state.value)
    }

    @Test
    fun `a failed read keeps the conversation and is followed by the next`() = runTest {
        val chat = chat()
        var fails = true
        answer = { if (fails) throw ServerProblemException(ServerProblem.Unreachable) else messages(agent("hi")) }
        val poll = launch { chat.poll(status) }
        runCurrent()
        assertEquals(ChatState(loadProblem = ServerProblem.Unreachable), chat.state.value)
        fails = false
        advanceTimeBy(8_001)
        assertNull(chat.state.value.loadProblem)
        fails = true
        advanceTimeBy(8_001)
        assertEquals(ServerProblem.Unreachable, chat.state.value.loadProblem)
        assertEquals("hi", chat.state.value.messages?.messages?.single()?.text)
        poll.cancel()
    }

    @Test
    fun `a failed send keeps the draft, a delivered one waits for its echo`() = runTest {
        val chat = chat()
        val text = "  Bitte prüfen\nund testen  "
        outcome = { SendProblem.NotReached }
        send(chat, text)
        assertEquals(text, chat.draft)
        assertEquals(SendProblem.NotReached, chat.state.value.sendProblem)
        assertFalse(chat.state.value.sending)
        assertEquals(emptyList(), chat.waiting())

        outcome = { null }
        chat.send()
        runCurrent()
        assertEquals("Bitte prüfen\nund testen", replies.last())
        assertEquals(listOf("Bitte prüfen\nund testen"), chat.waiting())
        assertEquals("", chat.draft)
        assertNull(chat.state.value.sendProblem)

        val echo = "<pasted_content id=\"a\">\nBitte prüfen\nund testen\n</pasted_content>"
        read(chat, user(echo, ts = 101_000))
        assertEquals(emptyList(), chat.waiting())
        read(chat)
        assertEquals(emptyList(), chat.waiting())
        assertEquals(SavedChat(), saved)
    }

    @Test
    fun `a send that is logged differently stays above its answer`() = runTest {
        val chat = chat()
        clock = 1
        send(chat, "first")
        assertNull(chat.state.value.sent.single().after)
        val earlier = agent("Hallo", ts = 50_000)
        read(chat, earlier)
        // The phone's clock is behind the server's; the transcript stamp anchors the send.
        send(chat, "Bitte prüfen")
        assertEquals(50_000, chat.state.value.sent.last().after)
        read(chat, earlier, user("Bitte prüfen (anders geloggt)", ts = 60_000), agent("Geprüft.", ts = 61_000))
        val log = ChatLog.of(chat.state.value, emptyMap())
        assertEquals(listOf(emptyList(), listOf("Bitte prüfen"), emptyList()), log.items.map { it.before.map { send -> send.text } })
        assertEquals(listOf("first"), log.tail.map { it.text })
    }

    @Test
    fun `one send at a time, and none without words`() = runTest {
        val chat = chat()
        send(chat, " \n")
        assertEquals(emptyList(), replies)
        val answered = CompletableDeferred<SendProblem?>()
        outcome = { answered.await() }
        send(chat, "go")
        assertTrue(chat.state.value.sending)
        chat.send()
        runCurrent()
        assertEquals(listOf("go"), replies)
        answered.complete(null)
        runCurrent()
        assertFalse(chat.state.value.sending)
    }

    @Test
    fun `a late answer clears only what was sent`() = runTest {
        val chat = chat()
        val answered = CompletableDeferred<SendProblem?>()
        outcome = { answered.await() }
        send(chat, "erste")
        chat.edit("neue Eingabe")
        answered.complete(null)
        runCurrent()
        assertEquals("neue Eingabe", chat.draft)
        assertEquals(listOf("erste"), chat.waiting())
    }

    @Test
    fun `a draft and waiting sends survive the end of the app`() = runTest {
        val before = chat()
        send(before, "sent")
        before.edit("typed")
        val after = chat(Json.decodeFromString(Json.encodeToString(saved)))
        assertEquals("typed", after.draft)
        assertEquals(listOf("sent"), after.waiting())
        assertNull(after.state.value.sendProblem)
        clock += 24 * 3_600_000
        assertEquals(emptyList(), chat(saved).waiting())
    }

    @Test
    fun `an app that ended while sending says that the message may have arrived`() = runTest {
        val before = chat()
        read(before, agent("ready", ts = 90_000))
        outcome = { CompletableDeferred<SendProblem?>().await() }
        send(before, "go")
        val after = chat(saved)
        assertEquals("go", after.draft)
        assertEquals(SendProblem.Unconfirmed, after.state.value.sendProblem)
        read(after, agent("ready", ts = 90_000), user("go", ts = 101_000))
        assertEquals("", after.draft)
        assertNull(after.state.value.sendProblem)
        assertEquals(SavedChat(), saved)
    }

    @Test
    fun `a message that arrived after all takes its notice and draft away`() = runTest {
        val arrives =
            listOf(
                SendProblem.NotSubmitted,
                SendProblem.Unconfirmed,
                SendProblem.Server(ServerProblem.ServerFailure(502)),
                SendProblem.Server(ServerProblem.NotShepherd),
                SendProblem.Machine("MacBook", MachineProblem.Timeout),
            )
        val never =
            listOf(SendProblem.Machine("MacBook", MachineProblem.Disconnected), SendProblem.NotReached, SendProblem.Refused("no"), SendProblem.Server(ServerProblem.Unreachable))
        for (problem in arrives + never) {
            val chat = chat()
            read(chat, agent("ready", ts = 90_000))
            outcome = { problem }
            send(chat, "go")
            assertEquals("go" to problem, chat.draft to chat.state.value.sendProblem)
            assertEquals(problem in arrives, saved.unconfirmed != null)
            read(chat, agent("ready", ts = 90_000), user("go", ts = 101_000))
            assertEquals(if (problem in arrives) "" else "go", chat.draft, "$problem")
            assertEquals(problem.takeIf { it in never }, chat.state.value.sendProblem)
        }
    }

    @Test
    fun `an earlier message with the same words is no proof`() = runTest {
        val chat = chat()
        val earlier = user("yes", ts = 99_000)
        read(chat, earlier)
        outcome = { SendProblem.Unconfirmed }
        send(chat, "yes")
        read(chat, earlier)
        assertEquals("yes", chat.draft)
        assertNotNull(chat.state.value.sendProblem)
        // What the operator typed since then stays.
        chat.edit("yes, and test it")
        read(chat, earlier, user("yes", ts = 101_000))
        assertEquals("yes, and test it", chat.draft)
        assertNull(chat.state.value.sendProblem)
    }

    private fun calls(vararg ids: String) =
        messages().copy(tools = ids.map { ActivityEntry(1, "Bash", "ls", ActivityStatus.ok, toolUseId = it) })

    private fun SessionChat.phase() = jump?.phase

    @Test
    fun `a jump finds a call at once, or after the next read, or says that it is missing`() = runTest {
        val chat = chat()
        answer = { calls("a") }
        chat.show("a")
        assertEquals(ChatJump.Phase.Looking, chat.phase())
        val poll = launch { chat.poll(status) }
        runCurrent()
        assertEquals(ChatJump.Phase.Found, chat.phase())
        val first = chat.jump?.request
        chat.show("a")
        assertEquals(ChatJump.Phase.Found, chat.phase())
        assertTrue(first != chat.jump?.request)
        chat.show("b")
        assertEquals(ChatJump.Phase.Looking, chat.phase())
        answer = { throw ServerProblemException(ServerProblem.Unreachable) }
        advanceTimeBy(8_001)
        assertEquals(ChatJump.Phase.Looking, chat.phase())
        answer = { calls("a") }
        advanceTimeBy(8_001)
        assertEquals(ChatJump.Phase.Missing, chat.phase())
        // An artifact may not say which call it came from.
        chat.show(null)
        assertEquals(ChatJump.Phase.Missing, chat.phase())
        poll.cancel()
    }

    @Test
    fun `the next message ends a jump`() = runTest {
        val chat = chat()
        chat.show("a")
        send(chat, "go on")
        assertNull(chat.jump)
    }
}
