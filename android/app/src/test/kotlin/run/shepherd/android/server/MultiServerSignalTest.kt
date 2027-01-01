package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.task.MemoryDrafts

/** What one server says stays with it (`MultiServerSignalTests.swift`). Both have a session with the same id. */
class MultiServerSignalTest {
    private val servers = List(2) { FakeShepherd() }
    private val connections =
        servers.map {
            ServerConnection(
                ServerProfile(it.url), StoredCredential(TOKEN, "tok_1"), OkHttpClient(), MemoryChats(), MemoryDrafts(), FakePhone(), MemoryPush(), fakeVoice(),
            )
        }
    private val sockets by lazy {
        servers.map { assertNotNull(it.sockets.poll(5, TimeUnit.SECONDS)) }
    }

    @BeforeTest
    fun setUp() {
        for (server in servers) {
            server.acceptEvents()
            server.on("GET /api/sessions", 200, "[${sessionJson("s")}]")
        }
        for (connection in connections) {
            connection.check()
            connection.follow(MutableStateFlow(AppPhase.Active))
            connection.await { it.live && it.loaded }
        }
        sockets
    }

    @AfterTest
    fun stop() {
        for (connection in connections) connection.close()
        for (server in servers) server.close()
    }

    private fun ServerConnection.await(condition: (FeedState) -> Boolean) = runBlocking { withTimeout(5_000) { feed.state.first(condition) } }

    private fun ServerConnection.status() = feed.state.value.session("s")?.status

    @Test
    fun `an event changes the session of its own server`() {
        sockets[1].send("session:status", """{"id":"s","status":"blocked"}""")
        connections[1].await { it.session("s")?.status == SessionStatus.blocked }
        assertEquals(SessionStatus.idle, connections[0].status())
        sockets[1].send("session:archived", """{"id":"s"}""")
        connections[1].await { it.session("s") == null }
        assertEquals(SessionStatus.idle, connections[0].status())
    }

    @Test
    fun `an expired sign-in or a server that is gone leaves the other live`() {
        servers[1].on("GET /api/me", 401, refusal("unauthorized"))
        connections[1].check()
        runBlocking { withTimeout(5_000) { connections[1].state.first { it == ServerState.SignInExpired } } }
        servers[1].close()
        connections[1].await { !it.live }
        assertTrue(connections[0].feed.state.value.live)
        assertTrue(runBlocking { withTimeout(5_000) { connections[0].state.first { it !is ServerState.Checking } } } is ServerState.Reachable)
        sockets[0].send("session:status", """{"id":"s","status":"running"}""")
        connections[0].await { it.session("s")?.status == SessionStatus.running }
    }
}
