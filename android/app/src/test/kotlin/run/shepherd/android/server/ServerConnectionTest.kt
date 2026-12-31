package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient

class ServerConnectionTest {
    private val server = MockWebServer()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()

    @BeforeTest fun start() = server.start()

    @AfterTest fun stop() = server.close()

    private fun check(): ServerState = runBlocking {
        ServerConnection(ServerProfile(server.url("/")), http).apply { check() }.state.value
    }

    private fun checkAnswer(code: Int, body: String): ServerState {
        server.enqueue(MockResponse(code = code, body = body))
        return check()
    }

    private val notShepherd = ServerState.Failed(ServerProblem.NotShepherd)

    @Test
    fun `a health answer is reachable with its version`() {
        assertEquals(ServerState.Reachable("2.13.0"), checkAnswer(200, """{"ok":true,"version":"2.13.0","new":1}"""))
        assertEquals("/api/health", server.takeRequest().url.encodedPath)
    }

    @Test
    fun `anything else that answers is not a Shepherd`() {
        val answers =
            listOf(
                200 to "<html>router login</html>",
                200 to "",
                200 to "{}",
                200 to "[]",
                200 to """{"ok":true}""",
                200 to """{"ok":true,"version":" "}""",
                200 to """{"ok":false,"version":"2.13.0"}""",
                204 to "",
                401 to "",
                404 to """{"ok":true,"version":"2.13.0"}""",
            )
        for ((code, body) in answers) assertEquals(notShepherd, checkAnswer(code, body), "$code $body")
    }

    @Test
    fun `a server error keeps its status`() =
        assertEquals(ServerState.Failed(ServerProblem.ServerFailure(502)), checkAnswer(502, "bad gateway"))

    @Test
    fun `a refused connection is unreachable`() {
        val url = server.url("/")
        server.close()
        val connection = ServerConnection(ServerProfile(url), http)
        runBlocking { connection.check() }
        assertEquals(ServerState.Failed(ServerProblem.Unreachable), connection.state.value)
    }

    @Test
    fun `a server that never answers is unreachable`() =
        // Nothing is enqueued, so the request hangs until the client gives up.
        assertEquals(ServerState.Failed(ServerProblem.Unreachable), check())
}
