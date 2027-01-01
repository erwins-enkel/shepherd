package run.shepherd.android.server

import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.api.models.SharedRepoRequest
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.grants.RepoAnswer

class SessionApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0

    @AfterTest fun stop() = server.close()

    private fun api(replies: OkHttpClient = http.sendingOnce(REPLY_LIMIT)) =
        SessionApi(shepherdApi(server.url, http), shepherdApi(server.url, replies), shepherdApi(server.url, http.forUploads())) { expired++ }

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
    fun `git and recap are read from the session's machine`() {
        val http = http.expecting("mac")
        val api = SessionApi(shepherdApi(server.url, http), shepherdApi(server.url, http), shepherdApi(server.url, http)) { expired++ }
        server.on("GET /api/sessions/s1/git", 200, """{"state":"none","checks":"none","deployConfigured":false}""")
        assertEquals(PrState.none, runBlocking { api.git("s1") }?.state)
        val recap = """{"sessionId":"s1","state":"ready","headline":"Done","body":"","openItems":[],"updatedAt":1,"blocks":[{"type":"mermaid"}]}"""
        server.on("GET /api/sessions/s1/recap", 200, recap)
        assertEquals(1, runBlocking { api.recap("s1") }?.blocks?.size)
        assertEquals(listOf("mac", "mac"), server.requests().map { it.second.headers["X-Shepherd-Expected-Host"] })

        server.on("GET /api/sessions/s1/git", 404, refusal("no forge for this repo"))
        server.on("GET /api/sessions/s1/recap", 404, refusal("not found"))
        assertNull(runBlocking { api.git("s1") })
        assertNull(runBlocking { api.recap("s1") })
        for (route in listOf("git", "recap")) server.on("GET /api/sessions/s1/$route", 404, "<html>")
        assertFailsWith<ServerProblemException> { runBlocking { api.git("s1") } }
        assertFailsWith<ServerProblemException> { runBlocking { api.recap("s1") } }
    }

    @Test
    fun `a file is put where the session's agent can read it`() {
        server.on("POST /api/uploads", 200, """{"path":"/w/.shepherd-uploads/1.png"}""")
        val file = File.createTempFile("upload", null).apply { writeText("pixels") }
        try {
            fun upload() = runBlocking { api().upload("s 1", file, "a.png", "image/png") {} }
            assertEquals("/w/.shepherd-uploads/1.png", upload())
            val request = server.requests().single().second
            assertEquals("s 1", request.url.queryParameter("session"))
            assertTrue("pixels" in request.body!!.utf8())
            server.on("POST /api/uploads", 404, refusal("unknown session"))
            assertEquals(UploadProblem.Refused("unknown session"), assertFailsWith<UploadException> { upload() }.problem)
        } finally {
            file.delete()
        }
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

    private fun <T> permission(code: Int, body: String, ask: suspend (SessionApi) -> T): T {
        for (route in listOf("POST /api/sessions/s1/gh-permission-request", "POST /api/sessions/s1/shared-repo-request", "DELETE /api/sessions/s1/shared-repo-grants", "POST /api/sessions/s1/quota/resume"))
            server.on(route, code, body)
        return runBlocking { ask(api()) }
    }

    @Test
    fun `an answer to a permission request says whether it is still open`() {
        suspend fun SessionApi.grant() = answerGhRequest("s1", granted = true)
        assertEquals(Written.Done(Unit), permission(200, """{"ok":true}""") { it.grant() })
        assertEquals("""{"outcome":"granted"}""", server.requests().single().second.body?.utf8())
        assertEquals(Written.Done(Unit), permission(404, refusal("no open gh permission request")) { it.grant() })
        val coded = """{"error":"no","code":"c"}"""
        assertEquals(Written.Refused("c", "no"), permission(404, coded) { it.grant() })
        assertEquals(Written.Refused("c", "no"), permission(409, coded) { it.grant() })
        assertEquals(Written.Refused("c", "no"), permission(502, coded) { it.grant() }, "the request stays open")
        assertEquals(Written.Lost, permission(502, "bad gateway") { it.grant() })
        assertEquals(Written.Lost, permission(404, "<html>") { it.grant() })
        assertEquals(Written.Lost, permission(504, """{"error":"x","code":"machine_timeout","machine":"Mac"}""") { it.grant() })
        val away = """{"error":"x","code":"machine_unreachable","reason":"disconnected","machine":"Mac"}"""
        assertEquals(Written.Refused("machine_unreachable", "x"), permission(502, away) { it.grant() })
    }

    @Test
    fun `an answer about another repository names exactly the request and its access`() {
        fun body(answer: RepoAnswer, access: RepoAccess? = null): String? {
            permission(200, """{"ok":true}""") { it.answerRepoRequest("s1", SharedRepoRequest("q1", "a/b", "r", 1, access), answer) }
            return server.requests().single().second.body?.utf8()
        }
        assertEquals("""{"requestId":"q1","outcome":"granted","access":"read","remember":false}""", body(RepoAnswer.Session))
        assertEquals("""{"requestId":"q1","outcome":"granted","access":"read","remember":true}""", body(RepoAnswer.Always))
        assertEquals(
            """{"requestId":"q1","outcome":"granted","access":"create_issues","remember":false}""",
            body(RepoAnswer.Session, RepoAccess.create_issues),
        )
        assertEquals("""{"requestId":"q1","outcome":"denied"}""", body(RepoAnswer.Deny))
        permission(200, """{"ok":true}""") { it.revokeRepoGrant("s1", "a/b", RepoAccess.create_issues) }
        val query = server.requests().single().second.url
        assertEquals("a/b" to "create_issues", query.queryParameter("repo") to query.queryParameter("access"))
    }

    @Test
    fun `a hold answers with what became of it`() {
        suspend fun SessionApi.resume() = resolveQuota("s1", resume = true)
        assertEquals(Written.Done(PlanQuotaStatus.prMinusMerged), permission(202, """{"ok":true,"status":"pr-merged"}""") { it.resume() })
        assertEquals(Written.Refused(null, "no forge"), permission(404, refusal("no forge")) { it.resume() })
        assertEquals(Written.Lost, permission(502, refusal("GitHub is down")) { it.resume() })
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

    private val asks = "POST /api/sessions/s1/answer-ask"
    private val prompts = "POST /api/sessions/s1/answer-prompt"

    private fun answerAsk() = runBlocking { api().answerAsk("s1", "tu1", listOf(RawAnswer("tu1", "0", listOf(1)))) }

    private fun answerPrompt() = runBlocking { api().answerPrompt("s1", "p1", 1) }

    @Test
    fun `an answer names the question or the prompt, never keys`() {
        server.on(asks, 200, """{"result":"verified"}""")
        server.on(prompts, 200, """{"result":"answered"}""")
        assertEquals(AnswerOutcome.Delivered to AnswerOutcome.Delivered, answerAsk() to answerPrompt())
        assertEquals(
            listOf(
                """{"toolUseId":"tu1","answers":[{"blockId":"tu1","questionId":"0","optionIndices":[1]}]}""",
                """{"promptId":"p1","optionIndex":1}""",
            ),
            server.requests().map { it.second.body?.utf8() },
        )
    }

    @Test
    fun `what became of an answer is told apart`() {
        fun coded(code: String) = """{"error":"$code","code":"$code"}"""
        fun check(route: String, answer: () -> AnswerOutcome, cases: List<Triple<Int, String, AnswerOutcome>>) {
            for ((status, body, outcome) in cases) {
                server.on(route, status, body)
                assertEquals(outcome, answer(), "$status $body")
            }
        }
        val both =
            listOf(
                Triple(200, """{"result":"unverified"}""", AnswerOutcome.Unverified),
                Triple(200, """{"result":"something new"}""", AnswerOutcome.Unverified),
                Triple(400, refusal("invalid"), AnswerOutcome.Invalid),
                Triple(404, refusal("not found"), AnswerOutcome.SessionGone),
                Triple(403, refusal("forbidden"), AnswerOutcome.Refused),
                Triple(502, "bad gateway", AnswerOutcome.Lost),
                Triple(200, "<html>hotel wifi</html>", AnswerOutcome.Lost),
                Triple(404, "<html>nothing here</html>", AnswerOutcome.Lost),
            )
        check(
            asks,
            ::answerAsk,
            both +
                listOf(
                    Triple(200, """{"result":"mismatch"}""", AnswerOutcome.Mismatch),
                    Triple(409, coded("ask_not_open"), AnswerOutcome.Stale),
                    Triple(409, refusal("ask_not_open"), AnswerOutcome.Stale),
                    Triple(409, coded("ask_in_flight"), AnswerOutcome.InFlight),
                    Triple(409, coded("ask_interrupted"), AnswerOutcome.Interrupted),
                ),
        )
        check(
            prompts,
            ::answerPrompt,
            both +
                listOf(
                    Triple(409, coded("prompt_not_open"), AnswerOutcome.Stale),
                    Triple(409, coded("prompt_in_flight"), AnswerOutcome.InFlight),
                    Triple(409, coded("terminal_unreachable"), AnswerOutcome.TerminalUnreachable),
                    Triple(400, coded("option_not_offered"), AnswerOutcome.Invalid),
                ),
        )
        assertEquals(0, expired)
        server.on(prompts, 401, refusal("unauthorized"))
        assertEquals(AnswerOutcome.Refused to 1, answerPrompt() to expired)
    }

    @Test
    fun `a lost answer is not repeated, and one that never left is told apart`() {
        for (route in listOf(asks, prompts))
            server.on(route) { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        assertEquals(AnswerOutcome.Lost to AnswerOutcome.Lost, answerAsk() to answerPrompt())
        assertEquals(listOf(asks, prompts), server.requests().map { it.first })
        server.close()
        assertEquals(AnswerOutcome.Offline, answerPrompt())
    }

    /** What a server says when the machine of a mirrored session gave no usable answer (`machineFailure` in forward.ts). */
    private fun machine(code: String, reason: String?) =
        """{"error":"x","code":"$code","machine":"MacBook"${reason?.let { ""","reason":"$it"""" }.orEmpty()}}"""

    @Test
    fun `only a machine its server knows to be away surely got nothing`() {
        fun outcomes(status: Int, body: String): Pair<SendProblem?, AnswerOutcome> {
            server.on(route, status, body)
            server.on(asks, status, body)
            server.on(prompts, status, body)
            assertEquals(answerAsk(), answerPrompt())
            return reply() to answerAsk()
        }
        fun machine(why: MachineProblem) = SendProblem.Machine("MacBook", why)
        val away = machine(MachineProblem.Disconnected) to AnswerOutcome.Refused
        assertEquals(away, outcomes(502, machine("machine_unreachable", "disconnected")))
        // The request had left, or the reason isn't known.
        val open = SendProblem.Server(ServerProblem.ServerFailure(502)) to AnswerOutcome.Lost
        for (reason in listOf("network", "bad_response", "redirect", "new one", null))
            assertEquals(open, outcomes(502, machine("machine_unreachable", reason)), "$reason")
        assertEquals(machine(MachineProblem.Timeout) to AnswerOutcome.Lost, outcomes(502, machine("machine_timeout", "timeout")))
        assertEquals(
            machine(MachineProblem.Unauthorized) to AnswerOutcome.Refused,
            outcomes(502, machine("machine_unauthorized", "token_rejected")),
        )
        for (code in listOf("remote_owner_changed", "remote_ambiguous"))
            assertEquals(machine(MachineProblem.OwnerChanged) to AnswerOutcome.Refused, outcomes(409, machine(code, null)))
        assertEquals(SendProblem.Refused("x") to AnswerOutcome.Refused, outcomes(409, machine("remote_unsupported", null)))
        val arrived = MachineProblem.entries.filter { machine(it).mayHaveArrived }
        assertEquals(listOf(MachineProblem.Timeout), arrived)
        assertTrue(open.first.mayHaveArrived)
        assertEquals(0, expired)
    }

    @Test
    fun `requests for a mirrored session name its machine`() {
        server.on(route, 200, """{"ok":true}""")
        reply(http.expecting("m1").sendingOnce(REPLY_LIMIT))
        reply()
        assertEquals(listOf("m1", null), server.requests().map { it.second.headers["X-Shepherd-Expected-Host"] })
    }
}
