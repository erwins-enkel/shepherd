package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RemoteDispatchState
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.api.models.ShapeBriefRequest
import run.shepherd.android.api.models.ShapeRequest
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.machines.LINUX
import run.shepherd.android.machines.MAC
import run.shepherd.android.machines.dispatchJson
import run.shepherd.android.task.shapeRound
import run.shepherd.android.task.shapeRoundJson

/** What [MachineApi] and [ShapeApi] make of a server's answers. */
class MachineApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0
    private val api = shepherdApi(server.url, http)
    private val once = shepherdApi(server.url, http.sendingOnce(CREATE_LIMIT))
    private val machines = MachineApi(api, once, once) { expired++ }
    private val shapes = ShapeApi(api, once, once) { expired++ }

    @AfterTest fun stop() = server.close()

    private fun preview() = runBlocking { machines.preview(PlacementRequest("/repos/a", requirements = listOf(Capability.xcode))) }

    private fun shapeProblem(code: Int, body: String): ShapeProblem {
        server.on("POST /api/shape", code, body)
        return assertFailsWith<ShapeException> { runBlocking { shapes.shape(ShapeRequest("/repos/a", "Rough", AgentProvider.claude)) } }.problem
    }

    @Test
    fun `a preview asks for what the task needs`() {
        server.on("POST /api/placement", 200, """{"active":true,"machines":[$LINUX,$MAC]}""")
        assertEquals(listOf("linux", "mac"), preview()?.machines?.map { it.instanceId })
        assertEquals("""{"repoPath":"/repos/a","requirements":["xcode"]}""", server.awaitRequest("POST /api/placement"))
    }

    @Test
    fun `a server without the choice is not a failure, anything else is`() {
        for (code in listOf(404, 403)) {
            server.on("POST /api/placement", code, refusal("no"))
            assertNull(preview())
        }
        server.on("POST /api/placement", 502)
        assertEquals(ServerProblem.ServerFailure(502), assertFailsWith<ServerProblemException> { preview() }.problem)
        server.on("POST /api/placement", 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { preview() }
        assertEquals(1, expired)
        server.on("POST /api/requirements/derive", 404, refusal("not found"))
        assertFailsWith<ServerProblemException> { runBlocking { machines.derive(RequirementsDeriveRequest("/repos/a", "do it")) } }
    }

    @Test
    fun `a cancel says whether the machine knows`() = runBlocking {
        server.on("DELETE /api/remote-dispatches/d1", 202, dispatchJson(state = "canceling", readiness = null))
        assertEquals(RemoteDispatchState.canceling, assertIs<Written.Done<RemoteDispatch>>(machines.cancel("d1")).value.state)
        server.on("DELETE /api/remote-dispatches/d1", 409, """{"error":"too late","code":"remote_dispatch_not_cancelable","dispatch":${dispatchJson(state = "started")}}""")
        assertEquals("remote_dispatch_not_cancelable", assertIs<Written.Refused>(machines.cancel("d1")).code)
    }

    @Test
    fun `a redirect answers as a start does`() = runBlocking {
        val route = "POST /api/remote-dispatches/d1/redirect"
        server.on(route, 201, sessionJson("s9"))
        val created = assertIs<Written.Done<CreateSessionResult>>(machines.redirect("d1", "linux")).value
        assertEquals("s9", assertIs<CreateSessionResult.Created>(created).session.id)
        assertEquals("""{"target":{"instanceId":"linux"}}""", server.awaitRequest(route))
        server.on(route, 200, """{"held":true,"id":"h1","count":1,"host":$LINUX}""")
        assertIs<CreateSessionResult.Held>(assertIs<Written.Done<CreateSessionResult>>(machines.redirect("d1", "linux")).value)
        server.on(route, 422, """{"error":"no","code":"missing_capabilities","host":$LINUX,"missing":[{"capability":"xcode","reason":"not_installed"}]}""")
        val lacking = assertIs<Written.Refused>(machines.redirect("d1", "linux"))
        assertEquals("moes-tavern" to "xcode", lacking.machine?.machine to lacking.machine?.missing?.single()?.capability)
        // The server took the task over, and its own start failed.
        server.on(route, 502, refusal("worktree add failed"))
        assertEquals(Written.Refused(null, "worktree add failed"), machines.redirect("d1", "linux"))
        // Something in between failed.
        server.on(route, 502, "<html>")
        assertEquals(Written.Lost, machines.redirect("d1", "linux"))
        // Nothing got to the machine, or nobody knows.
        server.on(route, 502, """{"error":"clonerepo_failed_auth","code":"remote_clone_failed","host":$LINUX}""")
        assertIs<Written.Refused>(machines.redirect("d1", "linux"))
        server.on(route, 504, """{"error":"no answer","code":"remote_dispatch_unknown","host":$LINUX}""")
        assertEquals(Written.Lost, machines.redirect("d1", "linux"))
    }

    @Test
    fun `a round that fails says why`() {
        assertEquals(ShapeProblem.EmptyPrompt, shapeProblem(422, refusal("empty-prompt")))
        assertEquals(ShapeProblem.SpawnFailed, shapeProblem(422, refusal("spawn-failed")))
        assertEquals(ShapeProblem.Timeout, shapeProblem(422, refusal("timeout")))
        assertEquals(ShapeProblem.Unavailable, shapeProblem(503, refusal("unavailable")))
        assertEquals(ShapeProblem.Server(ServerProblem.ServerFailure(502)), shapeProblem(502, "<html>"))
        server.on("POST /api/shape") { MockResponse.Builder().onResponseStart(SocketEffect.ShutdownConnection).build() }
        assertEquals(
            ShapeProblem.Timeout,
            assertFailsWith<ShapeException> { runBlocking { shapes.shape(ShapeRequest("/repos/a", "Rough", AgentProvider.claude)) } }.problem,
        )
    }

    @Test
    fun `a brief follows a round, and a hint is never an error`() = runBlocking {
        server.on("POST /api/shape", 200, shapeRoundJson())
        val round = shapes.shape(ShapeRequest("/repos/a", "Rough", AgentProvider.claude))
        assertEquals(shapeRound(), round)
        val request = ShapeBriefRequest(round.draft, round.block, emptyList())
        server.on("POST /api/shape/brief", 200, """{"brief":"Whole brief"}""")
        assertEquals("Whole brief", shapes.brief(request))
        server.on("POST /api/shape/brief", 400, refusal("invalid round"))
        assertEquals(ShapeProblem.NoBrief, assertFailsWith<ShapeException> { shapes.brief(request) }.problem)
        server.on("POST /api/shape/hint", 200, """{"hint":"prescribing"}""")
        assertTrue(shapes.prescribes("x"))
        server.on("POST /api/shape/hint", 200, """{"hint":null}""")
        assertFalse(shapes.prescribes("x"))
        server.on("POST /api/shape/hint", 500)
        assertFalse(shapes.prescribes("x"))
    }
}
