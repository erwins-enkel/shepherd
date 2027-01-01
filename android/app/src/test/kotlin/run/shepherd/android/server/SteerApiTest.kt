package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.client.shepherdApi

class SteerApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0
    private val api = SteerApi(shepherdApi(server.url, http), shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))) { expired++ }

    @AfterTest fun stop() = server.close()

    private val steer =
        ComposeSteer("1", "Tests", "run the tests", true, false, "🧪", listOf("shepherd"), listOf(AgentProvider.claude))
    private val json =
        """{"label":"Tests","text":"run the tests","id":"1","emoji":"🧪","inSteerBar":true,"onIssues":false,"repos":["shepherd"],"agentProviders":["claude"]}"""

    @Test
    fun `steers are read and saved with everything they have`() = runBlocking {
        server.on("GET /api/steers", 200, "[$json]")
        assertEquals(listOf(steer), api.steers())
        server.requests()
        server.on("PUT /api/steers", 200, "[$json]")
        assertEquals(Written.Done(listOf(steer)), api.save(listOf(steer)))
        assertEquals("[$json]", server.requests().single().second.body?.utf8())
    }

    @Test
    fun `a failed read and a refused save are no empty list`() = runBlocking {
        server.on("GET /api/steers", 502, "bad gateway")
        assertFailsWith<ServerProblemException> { api.steers() }
        server.on("PUT /api/steers", 503, """{"error":"read-only","code":"settings_source_unreachable"}""")
        assertEquals(Written.Refused("settings_source_unreachable", "read-only"), api.save(listOf(steer)))
        server.on("GET /api/steers", 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { api.steers() }
        assertEquals(1, expired)
    }
}
