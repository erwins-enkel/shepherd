package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.task.MemoryDrafts

class ServerConnectionTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()

    @AfterTest fun stop() = server.close()

    private fun check(): ServerState = runBlocking {
        val connection = ServerConnection(ServerProfile(server.url), StoredCredential(TOKEN, "tok_1"), http, MemoryChats(), MemoryDrafts(), FakePhone(), MemoryPush(), fakeVoice())
        connection.check().join()
        connection.close()
        connection.state.value
    }

    private val notShepherd = ServerState.Failed(ServerProblem.NotShepherd)

    @Test
    fun `an accepted token is reachable with the server's version`() {
        assertEquals(ServerState.Reachable("2.13.0"), check())
        val requests = server.requests()
        assertEquals(listOf("GET /api/me", "GET /api/health"), requests.map { it.first })
        assertEquals("Bearer $TOKEN", requests.first().second.headers["Authorization"])
    }

    @Test
    fun `only a Shepherd's own refusal ends the sign-in`() {
        server.on("GET /api/me", 401, refusal("unauthorized"))
        assertEquals(ServerState.SignInExpired, check())
        server.on("GET /api/me", 401, "<html>hotel wifi</html>")
        assertEquals(notShepherd, check())
    }

    @Test
    fun `anything else that answers is not a Shepherd`() {
        for (route in listOf("GET /api/me", "GET /api/health")) {
            val answers =
                listOf(
                    200 to "<html>router login</html>",
                    200 to "",
                    200 to "{}",
                    200 to "[]",
                    200 to """{"ok":true}""",
                    200 to """{"ok":true,"version":" "}""",
                    200 to """{"ok":false,"version":"2.13.0","authenticated":false}""",
                    204 to "",
                    404 to """{"ok":true,"version":"2.13.0"}""",
                )
            for ((code, body) in answers) {
                server.on(route, code, body)
                assertEquals(notShepherd, check(), "$route $code $body")
            }
            server.on(route, 200, """{"authenticated":true}""")
        }
    }

    @Test
    fun `a server error keeps its status`() {
        server.on("GET /api/me", 502, "bad gateway")
        assertEquals(ServerState.Failed(ServerProblem.ServerFailure(502)), check())
    }

    @Test
    fun `a server that hangs up or never answers is unreachable`() {
        val unreachable = ServerState.Failed(ServerProblem.Unreachable)
        server.on("GET /api/me") { MockResponse.Builder().onResponseStart(SocketEffect.Stall).build() }
        assertEquals(unreachable, check())
        server.close()
        assertEquals(unreachable, check())
    }
}
