package run.shepherd.android.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import run.shepherd.android.server.SendProblem
import run.shepherd.android.steers.steer

/** The cases of `SteerSendTests.swift` and the steer cases of `IOSChatTests.swift`, and what Android adds to them. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatSteerTest : ChatTestCase() {
    private val steer = steer("a")

    private fun SessionChat.phase() = state.value.steer?.phase

    @Test
    fun `a steer shows at once, leaves the draft alone and is confirmed for a moment`() = runTest {
        val chat = chat()
        chat.edit("mein Entwurf")
        val answered = CompletableDeferred<SendProblem?>()
        outcome = { answered.await() }
        chat.steer(steer)
        runCurrent()
        assertEquals(SteerSend("a", SteerSend.Phase.Sending), chat.state.value.steer)
        assertEquals(listOf("do a"), chat.waiting())
        assertFalse(chat.state.value.sending, "the draft can still be written")
        // One at a time: both are typed into the same prompt.
        chat.steer(steer("b"))
        chat.send()
        runCurrent()
        assertEquals(listOf("do a"), replies)
        answered.complete(null)
        runCurrent()
        assertEquals(SteerSend.Phase.Sent, chat.phase())
        assertEquals("mein Entwurf", chat.draft)
        advanceTimeBy(1_501)
        assertNull(chat.state.value.steer)
        read(chat, user("do a", ts = 101_000))
        assertEquals(emptyList(), chat.waiting())
        assertEquals(SavedChat(draft = "mein Entwurf"), saved)
    }

    @Test
    fun `a failed steer is taken back and says why until the next one`() = runTest {
        val chat = chat()
        outcome = { SendProblem.NotReached }
        chat.steer(steer)
        runCurrent()
        assertEquals(SteerSend("a", SteerSend.Phase.Failed(SendProblem.NotReached)), chat.state.value.steer)
        assertEquals(emptyList(), chat.waiting())
        assertNull(chat.state.value.sendProblem)
        advanceTimeBy(60_000)
        assertTrue(chat.phase() is SteerSend.Phase.Failed)
        outcome = { null }
        chat.steer(steer)
        runCurrent()
        assertEquals(SteerSend.Phase.Sent, chat.phase())
        assertEquals(listOf("do a"), chat.waiting())
    }

    @Test
    fun `a reply clears the notice about a steer`() = runTest {
        val chat = chat()
        outcome = { SendProblem.Unconfirmed }
        chat.steer(steer)
        runCurrent()
        outcome = { null }
        send(chat, "go")
        assertNull(chat.state.value.steer)
        assertNull(saved.unconfirmedSteer)
    }

    @Test
    fun `a steer without words is never sent`() = runTest {
        val chat = chat()
        chat.steer(steer.copy(text = " \n "))
        runCurrent()
        assertEquals(emptyList(), replies)
        assertNull(chat.state.value.steer)
    }

    @Test
    fun `an older timer doesn't clear the same steer sent again`() = runTest {
        val chat = chat()
        chat.steer(steer)
        advanceTimeBy(1_000)
        chat.steer(steer)
        advanceTimeBy(1_000)
        assertEquals(SteerSend.Phase.Sent, chat.phase())
        advanceTimeBy(600)
        assertNull(chat.state.value.steer)
    }

    @Test
    fun `a steer that arrived after all takes its notice away`() = runTest {
        val chat = chat()
        read(chat, agent("ready", ts = 90_000))
        outcome = { SendProblem.Unconfirmed }
        chat.steer(steer)
        runCurrent()
        assertEquals(SteerSend.Phase.Failed(SendProblem.Unconfirmed), chat.phase())
        read(chat, agent("ready", ts = 90_000), user("do a", ts = 101_000))
        assertNull(chat.state.value.steer)
        assertEquals(SavedChat(), saved)
    }

    @Test
    fun `an app that ended during a steer says that it may have arrived`() = runTest {
        val before = chat()
        before.edit("draft")
        read(before, agent("ready", ts = 90_000))
        outcome = { CompletableDeferred<SendProblem?>().await() }
        before.steer(steer)
        runCurrent()
        val after = chat(Json.decodeFromString(Json.encodeToString(saved)))
        assertEquals(SteerSend(null, SteerSend.Phase.Failed(SendProblem.Unconfirmed)), after.state.value.steer)
        assertEquals(emptyList(), after.waiting())
        assertEquals("draft", after.draft)
        read(after, agent("ready", ts = 90_000), user("do a", ts = 101_000))
        assertNull(after.state.value.steer)
    }
}
