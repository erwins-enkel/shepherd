package run.shepherd.android.chat

import java.io.File
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import okhttp3.OkHttpClient
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.SessionApi
import run.shepherd.android.server.UploadException
import run.shepherd.android.server.UploadProblem
import run.shepherd.android.task.Attachments
import run.shepherd.android.task.Picked

/** The attachment cases of `IOSChatTests.swift`, and what Android adds to them. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatAttachmentsTest : ChatTestCase() {
    private fun TestScope.attach(chat: SessionChat, vararg names: String) {
        chat.attach(names.map { Picked(it) })
        runCurrent()
    }

    private fun path(id: Int) = "/w/.shepherd-uploads/file$id"

    private fun text(words: String, id: Int) = "$words\n\nAttached file: `${path(id)}`"

    @Test
    fun `a file holds the reply back until it is uploaded, and a failed reply keeps its path`() = runTest {
        val chat = chat()
        chat.edit("Look at this")
        assertTrue(chat.canSend)
        upload = { throw UploadException(UploadProblem.Server(ServerProblem.Unreachable)) }
        chat.attach(listOf(Picked("image.png")))
        assertFalse(chat.canSend, "being copied")
        runCurrent()
        assertFalse(chat.canSend, "failed")
        chat.send()
        runCurrent()
        assertEquals(emptyList(), replies)

        val uploaded = CompletableDeferred<String>()
        upload = { uploaded.await() }
        chat.retry("file1")
        runCurrent()
        assertFalse(chat.canSend, "uploading")
        uploaded.complete(path(1))
        runCurrent()
        assertTrue(chat.canSend)

        outcome = { SendProblem.NotReached }
        chat.send()
        runCurrent()
        assertEquals("Look at this", chat.draft)
        assertEquals(path(1), chat.files.rows.single().file.path)
        outcome = { null }
        chat.send()
        runCurrent()
        assertEquals(listOf(text("Look at this", 1), text("Look at this", 1)), replies)
        assertEquals(emptyList(), chat.files.rows)
        assertEquals("", chat.draft)
        assertEquals(emptyList(), saved.attachments)
    }

    @Test
    fun `removing a failed file frees the reply`() = runTest {
        val chat = chat()
        chat.edit("go")
        upload = { throw UploadException(UploadProblem.TooLarge) }
        attach(chat, "a", "b")
        chat.detach("file1")
        assertFalse(chat.canSend)
        chat.detach("file2")
        assertTrue(chat.canSend)
    }

    @Test
    fun `a file needs no words, and files stay as they are while a reply is on its way`() = runTest {
        val chat = chat()
        attach(chat, "a.txt")
        val answered = CompletableDeferred<SendProblem?>()
        outcome = { answered.await() }
        chat.send()
        runCurrent()
        attach(chat, "late.txt")
        chat.detach("file1")
        assertEquals(listOf("file1"), chat.files.rows.map { it.id })
        answered.complete(null)
        runCurrent()
        assertEquals(listOf("Attached file: `${path(1)}`"), replies)
        assertEquals(1, chat.waiting().size)
        assertEquals(emptyList(), chat.files.rows)
    }

    @Test
    fun `a steer leaves the files alone`() = runTest {
        val chat = chat()
        attach(chat, "a.txt")
        chat.steer(run.shepherd.android.steers.steer("s"))
        runCurrent()
        assertEquals(listOf("do s"), replies)
        assertEquals(1, chat.files.rows.size)
    }

    @Test
    fun `no more than ten files go along`() = runTest {
        val chat = chat()
        attach(chat, *Array(12) { "f$it" })
        assertEquals(Attachments.MAX_FILES to 2, chat.files.rows.size to chat.leftOut)
        chat.detach("file1")
        assertEquals(0, chat.leftOut)
    }

    @Test
    fun `files survive the end of the app`() = runTest {
        attach(chat(), "a.txt")
        val after = chat(Json.decodeFromString(Json.encodeToString(saved)))
        assertEquals(path(1), after.files.rows.single().file.path)
        assertTrue(after.canSend)
    }

    @Test
    fun `a reply that arrived after all takes its files and words along, but not newer ones`() = runTest {
        val chat = chat()
        read(chat, agent("ready", ts = 90_000))
        attach(chat, "a.txt")
        outcome = { SendProblem.Unconfirmed }
        send(chat, "look")
        attach(chat, "b.txt")
        val arrived = arrayOf(agent("ready", ts = 90_000), user(text("look", 1), ts = 101_000))
        read(chat, *arrived)
        assertEquals("", chat.draft)
        assertEquals(listOf("file2"), chat.files.rows.map { it.id })
        assertNull(chat.state.value.sendProblem)

        send(chat, "second")
        chat.edit("second, changed")
        read(chat, *arrived, user(text("second", 2), ts = 102_000))
        assertEquals("second, changed", chat.draft)
        assertEquals(emptyList(), chat.files.rows)
    }

    @Test
    fun `a chat saved by an earlier version is still read`() {
        val old = """{"draft":"typed","waiting":[{"text":"sent","at":5,"id":"x"}],"unconfirmed":{"text":"typed","at":6,"id":"y"}}"""
        val chat = Json.decodeFromString<SavedChat>(old)
        assertEquals(listOf("typed", "sent", "typed"), listOf(chat.draft, chat.waiting.single().text, chat.unconfirmed?.text))
        assertEquals(emptyList(), chat.attachments)
    }

    @Test
    fun `only the files of sessions that are gone are deleted`() = runTest {
        val store = MemoryChats()
        val server = UUID.randomUUID()
        fun dir(session: String, of: UUID = server) = store.files.of(of, session)
        assertNotEquals(dir("../s1").name, dir("s1").name)
        assertEquals(dir("s1").parentFile, dir("../../s1").parentFile, "an id is never a path")
        val other = UUID.randomUUID()
        val all = listOf(dir("listed"), dir("open"), dir("gone"), dir("gone", other))
        for (dir in all) File(dir.apply { mkdirs() }, "file").writeText("x")
        val sessions = CompletableDeferred<List<String>>()
        val fake = FakeShepherd()
        val api = shepherdApi(fake.url, OkHttpClient())
        val chats =
            SessionChats(server, { SessionApi(api, api, api) {} }, store, sessions::await, backgroundScope, StandardTestDispatcher(testScheduler))
        runCurrent()
        chats.of("open")
        sessions.complete(listOf("listed"))
        runCurrent()
        assertEquals(listOf(true, true, false, true), all.map { it.exists() })
        store.forget(server)
        assertEquals(listOf(false, false, false, true), all.map { it.exists() })
        fake.close()
    }
}
