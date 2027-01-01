package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DependabotCommandBody
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.IssueFilterSettingsPatch
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.queues.StartChoice
import run.shepherd.android.queues.issue

class QueueApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private val reads = shepherdApi(server.url, http)
    private val once = shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))
    private var expired = 0
    private val api = QueueApi(reads, once, once, ActionApi(reads, once, once) { expired++ }) { expired++ }

    @AfterTest fun stop() = server.close()

    private fun <T> call(block: suspend QueueApi.() -> T): T = runBlocking { api.block() }

    private fun last() = server.requests().last().second

    private val snapshot = """{"generatedAt":5,"sections":[],"repoCount":1,"fallback":null,"failedRepoCount":0}"""
    private val record =
        """{"sessionId":"s1","desig":"TASK-1","repoPath":"/repos/a","prNumber":1,"prTitle":"x","steps":[],
            "trackingIssueUrl":null,"trackingIssueNumber":null,"createdAt":1,"updatedAt":1,"clearedAt":9}"""

    @Test
    fun `recommendations can be missing, new or the same`() {
        server.on("GET /api/up-next", 200, "null")
        assertEquals(Versioned.New(null, null), call { upNext(compute = true, etag = null) })
        assertNull(last().url.queryParameter("peek"), "opening the list lets the server look for newer ones")

        server.on("GET /api/up-next") { MockResponse.Builder().body(snapshot).addHeader("ETag", "W/\"a\"").build() }
        val new = assertIs<Versioned.New<*>>(call { upNext(compute = false, etag = null) })
        assertEquals("W/\"a\"", new.etag)
        assertEquals("1", last().url.queryParameter("peek"))

        server.on("GET /api/up-next", 304)
        assertEquals(Versioned.Same, call { upNext(compute = false, etag = "W/\"a\"") })
        assertEquals("W/\"a\"", last().headers["If-None-Match"])
    }

    @Test
    fun `a failed read never looks like missing recommendations`() {
        for ((code, body) in listOf(500 to refusal("x"), 404 to refusal("x"), 200 to "<html>")) {
            server.on("GET /api/up-next", code, body)
            assertFailsWith<ServerProblemException> { call { upNext(compute = false, etag = null) } }
        }
        server.on("GET /api/sessions/done", 200, "null")
        assertFailsWith<ServerProblemException> { call { finished(null) } }
        assertEquals(0, expired)
        server.on("GET /api/up-next", 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { call { upNext(compute = false, etag = null) } }
        assertEquals(1, expired)
    }

    @Test
    fun `a missing recap is known, a foreign 404 isn't`() {
        server.on("GET /api/sessions/s1/recap", 404, refusal("not found"))
        assertNull(call { recap("s1") })
        server.on("GET /api/sessions/s1/recap", 404, "<html>")
        assertFailsWith<ServerProblemException> { call { recap("s1") } }
    }

    @Test
    fun `starting issues reports all three lists, whatever the status`() {
        fun start(code: Int, created: String = "", held: String = "", errors: String = "", choice: StartChoice? = null, queue: Boolean = false): Written<UpNextStartResult> {
            server.on("POST /api/up-next/start", code, """{"created":[$created],"held":[$held],"errors":[$errors]}""")
            return call { start(listOf(issue(7), issue(8, "/b")), choice, queue) }
        }
        val items =
            """"items":[{"repoPath":"/a","issueRef":{"number":7,"url":"https://example.test/7","title":"Task"}},""" +
                """{"repoPath":"/b","issueRef":{"number":8,"url":"https://example.test/8","title":"Task"}}]"""
        val home = sessionJson("s9").replace("\"issueNumber\":null", "\"issueNumber\":null,\"homeIssueNumber\":7,\"homeIssueRepoPath\":\"/a\"")
        val all =
            start(
                201,
                home,
                """{"id":"h","repoPath":"/b","number":8,"reason":"queued"}""",
                """{"number":9,"error":"busy","code":"already_in_progress","desig":"TASK-3"}""",
            )
        val result = assertIs<Written.Done<UpNextStartResult>>(all).value
        assertEquals(7L to "/a", result.created.single().let { it.homeIssueNumber to it.homeIssueRepoPath })
        assertEquals(HeldReason.queued, result.held.single().reason)
        assertEquals("TASK-3", result.errors.single().desig)
        assertEquals("{$items}", last().body?.utf8())

        start(200, held = """{"id":"h","repoPath":"/b","number":8}""", choice = StartChoice(AgentProvider.codex), queue = true)
        assertEquals("""{$items,"agentProvider":"codex","queue":true}""", last().body?.utf8())
        // The word is the CLI's own default; leaving it out is the repository's.
        start(200, choice = StartChoice(AgentProvider.claude, "default", "high"))
        assertEquals("""{$items,"agentProvider":"claude","model":"default","effort":"high"}""", last().body?.utf8())

        val failed = start(502, errors = """{"number":7,"error":"no forge"}""")
        assertEquals("no forge", assertIs<Written.Done<UpNextStartResult>>(failed).value.errors.single().error)
        // Some proxy's 502 leaves it open.
        server.on("POST /api/up-next/start", 502, "<html>")
        assertEquals(Written.Lost, call { start(listOf(issue(7)), null, false) })
    }

    @Test
    fun `a start without an answer is not repeated`() {
        server.on("POST /api/up-next/start") {
            MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build()
        }
        assertEquals(Written.Lost, call { start(listOf(issue(7)), null, false) })
        assertEquals(1, server.requests().size)
    }

    @Test
    fun `a held task is replaced, gone or stays as it was`() {
        val request = CreateSessionRequest("/a", "main", "new", planGateEnabled = true, attachmentNames = listOf("a.png"))
        fun update() = call { updateHeld("h1", request) }
        server.on("PATCH /api/held/h1", 200, """{"id":"h1","repoPath":"/a","input":{"repoPath":"/a","baseBranch":"main","prompt":"new"},"createdAt":1}""")
        assertEquals(Written.Done(true), update())
        assertEquals(
            ShepherdJson.parseToJsonElement("""{"repoPath":"/a","baseBranch":"main","prompt":"new","planGateEnabled":true,"attachmentNames":["a.png"]}"""),
            ShepherdJson.parseToJsonElement(last().body?.utf8().orEmpty()),
        )
        server.on("PATCH /api/held/h1", 404, refusal("not found"))
        assertEquals(Written.Done(false), update())
        server.on("PATCH /api/held/h1", 404, "<html>")
        assertEquals(Written.Lost, update(), "a foreign 404 says nothing about the task")
        server.on("PATCH /api/held/h1", 400, refusal("no such branch"))
        assertEquals(Written.Refused(null, "no such branch"), update())
    }

    @Test
    fun `a merge sends what was shown and tells its answers apart`() {
        fun merge(code: Int, body: String): Written<PrMergeAnswer> {
            server.on("POST /api/prs/merge", code, body)
            return call { mergePr("/a", 4, MergeConfirmation("abc", "main"), MergeMethod.rebase, deleteBranch = false) }
        }
        assertEquals(Written.Done(PrMergeAnswer.Merged), merge(200, """{"ok":true}"""))
        assertEquals(
            """{"repo":"/a","number":4,"method":"rebase","deleteBranch":false,"confirm":{"headSha":"abc","baseRefName":"main"}}""",
            last().body?.utf8(),
        )
        val asked =
            merge(409, """{"error":"x","code":"merge_confirm_required","gate":{"handoff":"merger","handoffWho":"kai"},"headSha":"def"}""")
        val refusal = assertIs<PrMergeAnswer.Asks>(assertIs<Written.Done<PrMergeAnswer>>(asked).value).refusal
        assertEquals("kai" to "def", refusal.gate?.handoffWho to refusal.headSha)
        assertEquals(Written.Refused("stack_untested", "x"), merge(409, """{"error":"x","code":"stack_untested"}"""))
        assertEquals(Written.Refused(null, "conflict"), merge(409, refusal("conflict")))
        assertEquals(Written.Done(PrMergeAnswer.InProgress), merge(502, """{"error":"x","code":"merge_pending"}"""))
        assertEquals(Written.Done(PrMergeAnswer.Unclear("x")), merge(502, refusal("x")))
        assertEquals(Written.Lost, merge(504, "<html>"))
    }

    @Test
    fun `a pull request that no longer waits is null, one that can't be read is a failure`() {
        server.on("POST /api/up-next/pr-sync", 200, """{"pr":null}""")
        assertNull(call { syncPr("/a", 4) })
        server.on("POST /api/up-next/pr-sync", 503, refusal("unavailable"))
        assertEquals(
            ServerProblem.ServerFailure(503),
            assertFailsWith<ServerProblemException> { call { syncPr("/a", 4) } }.problem,
        )
    }

    @Test
    fun `a session that was to be created runs, waits, didn't start or may have`() {
        val request = CreateSessionRequest("/a", "main", "land them", mergeTrainPrs = listOf(2, 3), planGateEnabled = false)
        fun create() = call { create(request) }
        server.on("POST /api/sessions", 201, sessionJson("s1"))
        assertEquals("s1", assertIs<CreateSessionResult.Created>(assertIs<Written.Done<*>>(create()).value).session.id)
        assertEquals(
            ShepherdJson.parseToJsonElement(
                """{"repoPath":"/a","baseBranch":"main","prompt":"land them","mergeTrainPrs":[2,3],"planGateEnabled":false}"""
            ),
            ShepherdJson.parseToJsonElement(last().body?.utf8().orEmpty()),
        )
        server.on("POST /api/sessions", 200, """{"held":true,"id":"h1","count":1}""")
        assertIs<CreateSessionResult.Held>(assertIs<Written.Done<*>>(create()).value)
        for (code in listOf(400, 409, 500)) {
            server.on("POST /api/sessions", code, refusal("no"))
            assertEquals(Written.Refused(null, "no"), create())
        }
        for (code in listOf("remote_dispatch_unknown", "dispatch_interrupted", "remote_dispatch_cancel_pending"))
            for (status in listOf(409, 502)) {
                server.on("POST /api/sessions", status, """{"error":"x","code":"$code"}""")
                assertEquals(Written.Lost, create(), "$code $status")
            }
        server.on("POST /api/sessions", 502, "<html>")
        assertEquals(Written.Lost, create())
    }

    @Test
    fun `a command names its dependency only when there is one`() {
        server.on("POST /api/prs/dependabot-command", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { commandPr("/a", 4, DependabotCommandBody.Command.recreate, null) })
        assertEquals("""{"repo":"/a","number":4,"command":"recreate"}""", last().body?.utf8())
        assertEquals(Written.Done(Unit), call { commandPr("/a", 4, DependabotCommandBody.Command.ignore_major, "@types/x") })
        assertEquals("""{"repo":"/a","number":4,"command":"ignore_major","dependency":"@types/x"}""", last().body?.utf8())
        server.on("POST /api/prs/dependabot-command", 400, refusal("invalid command"))
        assertEquals(
            Written.Refused(null, "invalid command"),
            call { commandPr("/a", 4, DependabotCommandBody.Command.ignore_minor, "x") },
        )
    }

    @Test
    fun `an unreadable default branch is a failure`() {
        server.on("GET /api/branches", 200, """{"branches":["a","trunk"],"current":"a","default":"trunk"}""")
        assertEquals("trunk", call { defaultBranch("/a") })
        server.on("GET /api/branches", 500, refusal("x"))
        assertFailsWith<ServerProblemException> { call { defaultBranch("/a") } }
    }

    @Test
    fun `owed steps reach the agent or say why not`() {
        server.on("GET /api/manual-steps/s1/prompt", 200, """{"prompt":"do it"}""")
        assertEquals(Written.Done("do it"), call { owedPrompt("s1") })
        server.on("GET /api/manual-steps/s1/prompt", 409, """{"error":"x","code":"nothing_open"}""")
        assertEquals(Written.Refused("nothing_open", "x"), call { owedPrompt("s1") })
        server.on("POST /api/manual-steps/s1/handoff", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { handOff("s1") })
        for (code in listOf("nothing_open", "session_not_live", "not_delivered", "reply_pasted_not_submitted")) {
            server.on("POST /api/manual-steps/s1/handoff", 409, """{"error":"x","code":"$code"}""")
            assertEquals(Written.Refused(code, "x"), call { handOff("s1") })
        }
        server.on("POST /api/manual-steps/s1/handoff") { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        server.requests()
        assertEquals(Written.Lost, call { handOff("s1") })
        assertEquals(1, server.requests().size)
    }

    @Test
    fun `the other writes`() {
        server.on("POST /api/up-next/pr-fix", 409, """{"error":"busy","code":"pr_in_flight"}""")
        assertEquals(Written.Refused("pr_in_flight", "busy"), call { fixPr("/a", 4) })
        server.on("POST /api/held/h1/spawn", 502, refusal("no room"))
        assertEquals(Written.Refused(null, "no room"), call { spawnHeld("h1") })
        server.on("DELETE /api/held/h1", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { discardHeld("h1") })
        server.on("POST /api/sessions/s1/restore", 409, """{"error":"gone","code":"branch_gone"}""")
        assertEquals(Written.Refused("branch_gone", "gone"), call { restore("s1") })
        server.on("POST /api/manual-steps/s1/dismiss", 200, record)
        assertEquals(Written.Done(Unit), call { dismissSteps("s1") })
        server.on("POST /api/manual-steps/s1/steps/a", 200, record)
        assertEquals(Written.Done(Unit), call { tickStep("s1", "a", true) })
        server.on("PATCH /api/settings", 200, "{}")
        assertEquals(Written.Done(null), call { saveFilter(IssueFilterSettingsPatch(hiddenLabels = listOf("wip"))) })
        assertEquals("""{"issueFilter":{"hiddenLabels":["wip"]}}""", last().body?.utf8())
        call { saveFilter(IssueFilterSettingsPatch(repoOverrides = mapOf("/a" to "hide"))) }
        assertEquals("""{"issueFilter":{"repoOverrides":{"/a":"hide"}}}""", last().body?.utf8())
        call { saveFilter(IssueFilterSettingsPatch(repoOverrides = emptyMap())) }
        assertEquals("""{"issueFilter":{"repoOverrides":{}}}""", last().body?.utf8())
    }
}
