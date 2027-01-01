package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonNull
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.EpicAutoFixRequest
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.epics.calendar
import run.shepherd.android.epics.completed
import run.shepherd.android.epics.completedJson
import run.shepherd.android.epics.epic193
import run.shepherd.android.epics.studio

class EpicApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private val once = shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))
    private var expired = 0
    private val api = EpicApi(shepherdApi(server.url, http), once, once) { expired++ }

    @AfterTest fun stop() = server.close()

    private fun <T> call(block: suspend EpicApi.() -> T): T = runBlocking { api.block() }

    private fun last() = server.requests().last().second

    private val epicJson = ShepherdJson.encodeToString(epic193())
    private val start = EpicRunPatch(status = EpicRunPatch.Status.running, model = JsonNull)

    @Test
    fun `reads name the epic and fail when they can't be read`() {
        server.on("GET /api/epic", 200, epicJson)
        assertEquals(epic193(), call { epic(calendar) })
        val asked = last().url
        assertEquals(listOf("/repos/calendar", "193"), listOf("repo", "parent").map(asked::queryParameter))
        server.on("GET /api/epics/history", 200, "[${completedJson()}]")
        assertEquals(listOf(completed()), call { history() })
        server.on("POST /api/placement", 200, """{"active":true,"machines":[${ShepherdJson.encodeToString(studio)}]}""")
        assertEquals(listOf(studio), call { machines("/repos/calendar") })
        for ((code, body) in listOf(500 to refusal("x"), 404 to refusal("x"), 200 to "<html>")) {
            server.on("GET /api/drain", code, body)
            assertFailsWith<ServerProblemException> { call { drain() } }
        }
        assertEquals(0, expired)
        server.on("GET /api/drain", 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { call { drain() } }
        assertEquals(1, expired)
    }

    @Test
    fun `a start refuses to take over unless it was said how`() {
        server.on("PUT /api/epic", 200, epicJson)
        fun flags(supersede: EpicServer.Supersede?): List<String?> {
            assertEquals(Written.Done(epic193()), call { patch(calendar, start, supersede) })
            val request = last()
            assertEquals("""{"status":"running","model":null}""", request.body?.utf8())
            return listOf("noSupersede", "requeueLeader").map(request.url::queryParameter)
        }
        assertEquals(listOf("1", null), flags(null))
        assertEquals(listOf(null, "1"), flags(EpicServer.Supersede.Requeue))
        assertEquals(listOf(null, null), flags(EpicServer.Supersede.Drop))
        server.on("PUT /api/epic", 409, refusal("another epic leads"))
        assertEquals(Written.Refused(EpicServer.CONFLICT, "another epic leads"), call { patch(calendar, start, null) })
    }

    @Test
    fun `a write may answer without the epic`() {
        server.on("POST /api/epic/approve-next", 200, """{"ok":true}""")
        assertEquals(Written.Done(null), call { approveNext(calendar) })
        server.on("POST /api/epic/approve-next", 200, """{"ok":false}""")
        assertEquals(Written.Lost, call { approveNext(calendar) })
    }

    @Test
    fun `an approval without an answer is not repeated`() {
        server.on("POST /api/epic/approve-next") { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        assertEquals(Written.Lost, call { approveNext(calendar) })
        assertEquals(1, server.requests().size)
    }

    @Test
    fun `a refusal is named by its reason`() {
        server.on("POST /api/epic/base-rework", 202, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { reworkBase(calendar) })
        server.on("POST /api/epic/base-rework", 409, """{"error":"repair live","reason":"busy"}""")
        assertEquals(Written.Refused("busy", "repair live"), call { reworkBase(calendar) })
        server.on("POST /api/epic/base-override", 502, """{"error":"fetch failed","reason":"transient"}""")
        assertEquals(Written.Refused("transient", "fetch failed"), call { overrideBase(calendar, BaseHold.Predecessor) })
        assertEquals("predecessor", last().url.queryParameter("kind"))
        server.on("POST /api/epic/base-override", 502, "<html>")
        assertEquals(Written.Lost, call { overrideBase(calendar, BaseHold.Base) })
    }

    @Test
    fun `undoing a fix sends back what the server said was there before`() {
        val answer = """{"previous":{"sandboxProfile":"standard","agentProvider":null},
            "blockers":{"agentProvider":"claude","causes":[],"options":[],"preselect":null}}"""
        server.on("POST /api/epic/auto-fix", 200, answer)
        val fixed = call { applyFix(calendar, EpicAutoFixRequest(option = EpicAutoFixRequest.Option.trusted)) }
        last()
        val previous = (fixed as Written.Done).value.previous
        call { applyFix(calendar, EpicAutoFixRequest(restore = previous)) }
        assertEquals("""{"restore":{"sandboxProfile":"standard","agentProvider":null}}""", last().body?.utf8())
    }

    @Test
    fun `the other writes go to their own route`() {
        val target = """{"repo":"/repos/calendar","parent":193}"""
        val routes =
            mapOf(
                LandingAction.Land to "land",
                LandingAction.Dismiss to "dismiss",
                LandingAction.Acknowledge to "acknowledge",
                LandingAction.AckMigrations to "ack-migrations",
                LandingAction.ResolveConflicts to "resolve-conflicts",
                LandingAction.RepairCi to "repair-ci",
            )
        assertEquals(LandingAction.entries.toSet(), routes.keys)
        for ((action, route) in routes) {
            server.on("POST /api/epics/completed/$route", 200, """{"ok":true}""")
            assertEquals(Written.Done(Unit), call { settle(calendar, action) })
            assertEquals(target, last().body?.utf8())
        }
        server.on("POST /api/epics/completed/land", 502, refusal("merge failed"))
        assertEquals(Written.Refused(null, "merge failed"), call { settle(calendar, LandingAction.Land) })
        server.on(
            "POST /api/issues/188/drain",
            200,
            """{"operation":"release","issueNumber":188,"state":"open","queued":true,"claimed":false,"priority":"normal",
                "priorityLabels":[]}""",
        )
        assertEquals(Written.Done(Unit), call { releaseClaim("/repos/calendar", 188) })
        val release = last()
        assertEquals("""{"operation":"release"}""", release.body?.utf8())
        assertEquals("/repos/calendar", release.url.queryParameter("repo"))
        assertNull(release.url.queryParameter("parent"))
    }
}
