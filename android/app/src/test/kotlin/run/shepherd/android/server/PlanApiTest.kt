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
import run.shepherd.android.R
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PlanReviewTrigger
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.words

class PlanApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0
    private val api = PlanApi(shepherdApi(server.url, http), shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))) { expired++ }

    @AfterTest fun stop() = server.close()

    private val go = "POST /api/sessions/s1/go"

    private fun go() = runBlocking { api.go("s1", "abc", skipEffortSwitch = false) }

    @Test
    fun `go names the plan it starts`() {
        server.on(go, 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), go())
        assertEquals("""{"skipEffortSwitch":false,"planHash":"abc"}""", server.requests().single().second.body?.utf8())
    }

    @Test
    fun `a write is refused only by Shepherd's own answer`() {
        fun answer(code: Int, body: String): Written<Unit> {
            server.on(go, code, body)
            return go()
        }
        assertEquals(Written.Refused("plan_changed", "x"), answer(409, """{"error":"x","code":"plan_changed"}"""))
        assertEquals(Written.Refused(null, "plan not approved"), answer(409, refusal("plan not approved")))
        assertEquals(Written.Lost, answer(409, "<html>proxy</html>"))
        assertEquals(Written.Lost, answer(500, refusal("boom")))
        assertEquals(Written.Lost, answer(200, "<html>hotel wifi</html>"))
        assertEquals(Written.Lost, answer(200, """{"ok":false}"""))
        assertEquals(0, expired)
        assertEquals(Written.Refused(null, "unauthorized"), answer(401, refusal("unauthorized")))
        assertEquals(1, expired)
    }

    @Test
    fun `a lost answer isn't asked for again`() {
        server.on(go) { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        assertEquals(Written.Lost, go())
        assertEquals(1, server.requests().count { it.first == go })
        server.close()
        assertEquals(Written.Offline, go())
    }

    @Test
    fun `the other writes read their answers`() = runBlocking {
        server.on("POST /api/sessions/s1/review-plan", 202, """{"ok":true,"status":"started-at-cap"}""")
        assertEquals(Written.Done(PlanReviewTrigger.startedMinusAtMinusCap), api.review("s1"))
        server.on("POST /api/sessions/s1/quota/resume", 202, """{"ok":true,"status":"resumed"}""")
        assertEquals(Written.Done(PlanQuotaStatus.resumed), api.resolveStall("s1", resume = true))
        server.on("POST /api/sessions/s1/quota/dismiss", 202, """{"ok":true,"status":"later"}""")
        assertEquals(Written.Done(PlanQuotaStatus.unknown_default_open_api), api.resolveStall("s1", resume = false))
        server.on("POST /api/sessions/s1/answer-plan-questions", 200, """{"ok":true,"delivered":false,"deliveryPending":true}""")
        val answered = api.answer("s1", listOf(RawAnswer("b", "q", emptyList()))) as Written.Done
        assertEquals(false to true, answered.value.delivered to answered.value.deliveryPending)
        server.on("POST /api/sessions/s1/queue/approve", 200, """{"sessionId":"other","steps":[],"approved":true}""")
        assertEquals(Written.Lost, api.approveQueue("s1"))
    }

    @Test
    fun `a missing plan is told from a failed read`() {
        val route = "GET /api/sessions/s1/plan"
        fun plan() = runBlocking { api.plan("s1") }
        server.on(route, 200, """{"plan":"Do it","planHash":"abc","revision":null}""")
        assertEquals("abc", plan()?.planHash)
        server.on(route, 404, """{"error":"none","code":"no_plan"}""")
        assertNull(plan())
        for ((code, body) in listOf(404 to refusal("not found"), 404 to "<html/>", 500 to "", 200 to "{}")) {
            server.on(route, code, body)
            assertFailsWith<ServerProblemException> { plan() }
        }
        assertEquals(0, expired)
        server.on(route, 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { plan() }
        assertEquals(1, expired)
    }

    @Test
    fun `a plan on a machine isn't started only if the machine surely got nothing`() {
        fun answer(status: Int, code: String, reason: String): Written<Unit> {
            server.on(go, status, """{"error":"x","code":"$code","reason":"$reason","machine":"MacBook"}""")
            return go()
        }
        val away = answer(502, "machine_unreachable", "disconnected") as Written.Refused
        assertEquals(words(R.string.remote_action_unreachable, "MacBook"), away.notPassedOn)
        val denied = answer(502, "machine_unauthorized", "token_rejected") as Written.Refused
        assertEquals(words(R.string.remote_action_unauthorized, "MacBook"), denied.notPassedOn)
        val moved = answer(409, "remote_owner_changed", "") as Written.Refused
        assertEquals(words(R.string.remote_plan_changed), moved.notPassedOn)
        assertEquals(Written.Lost, answer(502, "machine_timeout", "timeout"))
        assertEquals(Written.Lost, answer(502, "machine_unreachable", "network"))
    }

    @Test
    fun `a machine's plan gates are asked for by its name`() {
        val theirs = PlanApi(shepherdApi(server.url, http), shepherdApi(server.url, http), "mac") { expired++ }
        server.on("GET /api/plan-gates", 200, "{}")
        runBlocking { theirs.gates() }
        assertEquals("mac", server.requests().single().second.url.queryParameter("host"))
    }
}
