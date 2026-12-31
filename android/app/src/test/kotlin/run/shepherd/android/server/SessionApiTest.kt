package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.client.shepherdApi

class SessionApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0

    @AfterTest fun stop() = server.close()

    private fun api(replies: OkHttpClient = http.sendingOnce(REPLY_LIMIT)) =
        SessionApi(shepherdApi(server.url, http), shepherdApi(server.url, replies)) { expired++ }

    private fun reply(replies: OkHttpClient = http.sendingOnce(REPLY_LIMIT)) = runBlocking { api(replies).reply("s1", "go on") }

    private val route = "POST /api/sessions/s1/reply"

    private fun posts() = server.requests().count { it.first == route }

    @Test
    fun `a reply asks to resume and is delivered`() {
        server.on(route, 200, """{"ok":true,"hold":null}""")
        assertNull(reply())
        val request = server.requests().single().second
        assertEquals("""{"text":"go on","resume":true}""", request.body?.utf8())
    }

    @Test
    fun `every refusal says what happened`() {
        fun answer(code: Int, body: String): SendProblem? {
            server.on(route, code, body)
            return reply()
        }
        val pasted = """{"error":"x","code":"reply_pasted_not_submitted"}"""
        assertEquals(SendProblem.NotSubmitted, answer(409, pasted))
        assertEquals(SendProblem.NotReached, answer(404, refusal("not found")))
        assertEquals(SendProblem.Refused("too long"), answer(400, refusal("too long")))
        assertEquals(SendProblem.Server(ServerProblem.ServerFailure(502)), answer(502, "bad gateway"))
        val notShepherd = SendProblem.Server(ServerProblem.NotShepherd)
        assertEquals(notShepherd, answer(200, "<html>hotel wifi</html>"))
        assertEquals(notShepherd, answer(200, """{"ok":false}"""))
        assertEquals(notShepherd, answer(404, "<html>nothing here</html>"))
        assertEquals(0, expired)
        answer(401, refusal("unauthorized"))
        assertEquals(1, expired)
    }

    @Test
    fun `an answer that gets lost is not a failure, and nothing is sent twice`() {
        val short = http.sendingOnce(REPLY_LIMIT).newBuilder().callTimeout(500, TimeUnit.MILLISECONDS).build()
        for (effect in listOf(SocketEffect.Stall, SocketEffect.CloseSocket())) {
            server.on(route) { MockResponse.Builder().onResponseStart(effect).build() }
            assertEquals(SendProblem.Unconfirmed, reply(short), "$effect")
            assertEquals(1, posts(), "$effect")
        }
        server.on(route) { MockResponse.Builder().body("""{"ok":true}""").onResponseBody(SocketEffect.CloseSocket()).build() }
        assertEquals(SendProblem.Unconfirmed, reply(short))
        assertEquals(1, posts())
    }

    @Test
    fun `without a connection nothing was sent`() {
        server.url
        server.close()
        assertEquals(SendProblem.Server(ServerProblem.Unreachable), reply())
    }

    @Test
    fun `a slow resume outlasts the usual limits`() {
        server.on(route) {
            MockResponse.Builder().body("""{"ok":true}""").headersDelay(11, TimeUnit.SECONDS).build()
        }
        // The app's own client, with OkHttp's default read timeout of 10 seconds.
        assertNull(reply(OkHttpClient.Builder().callTimeout(10, TimeUnit.SECONDS).build().sendingOnce(REPLY_LIMIT)))
    }

    @Test
    fun `messages come with the operator's own and the tools`() {
        val body =
            """{"messages":[{"role":"user","text":"hi","ts":1}],"awaitingInput":false,"pendingQuestion":null,
               "unavailable":null,"tools":[{"ts":2,"tool":"Bash","summary":"ls","status":"ok"}]}"""
        server.on("GET /api/sessions/s1/messages", 200, body)
        val messages = runBlocking { api().messages("s1") }
        assertEquals("hi" to "Bash", messages.messages.single().text to messages.tools?.single()?.tool)
        assertEquals("limit=50&includeUser=true&includeTools=true", server.requests().single().second.url.query)
    }

    @Test
    fun `a failed read is never an empty answer`() {
        fun failure(code: Int, body: String): ServerProblem {
            server.on("GET /api/sessions/s1/activity", code, body)
            return assertFailsWith<ServerProblemException> { runBlocking { api().activity("s1") } }.problem
        }
        assertEquals(ServerProblem.NotShepherd, failure(404, refusal("not found")))
        assertEquals(ServerProblem.ServerFailure(500), failure(500, ""))
        assertEquals(0, expired)
        failure(401, refusal("unauthorized"))
        assertEquals(1, expired)
    }
}
