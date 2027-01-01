package run.shepherd.android.server

import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.machines.MachineRefusal

class TaskApiTest {
    @get:Rule val folder = TemporaryFolder()

    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0

    @AfterTest fun stop() = server.close()

    private fun api(creates: OkHttpClient = http.sendingOnce(CREATE_LIMIT)) =
        TaskApi(
            shepherdApi(server.url, http),
            shepherdApi(server.url, creates),
            shepherdApi(server.url, http.forUploads()),
        ) {
            expired++
        }

    private val request = CreateSessionRequest(repoPath = "/repos/a", baseBranch = "main", prompt = "do it")

    private fun create(creates: OkHttpClient = http.sendingOnce(CREATE_LIMIT)) = runBlocking {
        api(creates).create(request, "spawn-1", "key-1")
    }

    private fun failure(code: Int, body: String): StartProblem {
        server.on("POST /api/sessions", code, body)
        return assertIs<StartResult.Failed>(create()).problem
    }

    @Test
    fun `a start carries its key and spawn ID`() {
        server.on("POST /api/sessions", 201, sessionJson("s9"))
        assertEquals("s9", assertIs<StartResult.Started>(create()).session.id)
        val sent = server.requests().single().second
        assertEquals("key-1" to "spawn-1", sent.headers["Idempotency-Key"] to sent.headers["X-Shepherd-Spawn-Id"])
        assertEquals("""{"repoPath":"/repos/a","baseBranch":"main","prompt":"do it"}""", sent.body?.utf8())
    }

    @Test
    fun `a held task is not a started one`() {
        server.on("POST /api/sessions", 200, """{"held":true,"id":"h1","count":1,"reason":"usage"}""")
        assertEquals("h1", assertIs<StartResult.Held>(create()).task.id)
    }

    @Test
    fun `Shepherd's refusal keeps its words, whatever the status`() {
        assertEquals(StartProblem.Refused("base ref not found"), failure(502, refusal("base ref not found")))
        assertEquals(StartProblem.Refused("name in use"), failure(409, refusal("name in use")))
        assertEquals(StartProblem.Refused("attachment does not exist", invalid = true), failure(400, refusal("attachment does not exist")))
    }

    @Test
    fun `a start that was cut off may be running`() {
        for (code in listOf("dispatch_interrupted", "remote_dispatch_cancel_pending"))
            assertEquals(StartProblem.Interrupted, failure(409, """{"error":"cut off","code":"$code"}"""), code)
    }

    @Test
    fun `only Shepherd's own refusal means that nothing runs`() {
        assertEquals(StartProblem.MayHaveStarted, failure(504, """{"error":"no answer","code":"remote_dispatch_unknown"}"""))
        assertEquals(StartProblem.MayHaveStarted, failure(502, "<html>bad gateway</html>"))
        assertEquals(StartProblem.MayHaveStarted, failure(201, """{"unexpected":true}"""))
        assertEquals(StartProblem.NotReached(ServerProblem.NotShepherd), failure(404, "<html>hotel wifi</html>"))
        assertEquals(0, expired)
        assertEquals(StartProblem.SignInExpired, failure(401, refusal("unauthorized")))
        assertEquals(1, expired)
    }

    @Test
    fun `a lost answer is told apart from a request that never left`() {
        for (effect in listOf(SocketEffect.Stall, SocketEffect.CloseSocket())) {
            server.on("POST /api/sessions") { MockResponse.Builder().onResponseStart(effect).build() }
            assertEquals(StartResult.Failed(StartProblem.MayHaveStarted), create(http.sendingOnce(500.milliseconds)))
            assertEquals(1, server.requests().size, "sent once")
        }
        server.close()
        assertEquals(StartResult.Failed(StartProblem.NotReached(ServerProblem.Unreachable)), create())
    }

    @Test
    fun `a cancelled start is no refusal`() {
        assertEquals(StartProblem.Canceled, failure(409, """{"error":"spawn canceled","code":"spawn_canceled"}"""))
    }

    @Test
    fun `only the server can say that there was something to cancel`() {
        fun cancel(code: Int, body: String): Boolean {
            server.on("POST /api/spawns/spawn-1/cancel", code, body)
            return runBlocking { api().cancel("spawn-1") }
        }
        assertEquals(true, cancel(200, """{"canceled":true}"""))
        assertEquals(false, cancel(200, """{"canceled":false}"""))
        assertEquals(false, cancel(404, refusal("no such spawn in flight")))
        for ((code, body) in listOf(404 to "<html>hotel wifi</html>", 502 to "bad gateway"))
            assertFailsWith<ServerProblemException>("$code") { cancel(code, body) }
    }

    @Test
    fun `commands are asked for by CLI`() {
        server.on("GET /api/commands", 200, """{"commands":[{"name":"ship","description":"","scope":"project","invocations":{"codex":"${'$'}ship"}}]}""")
        val commands = runBlocking { api().commands("/repos/a", AgentProvider.codex) }
        assertEquals("\$ship", commands.single().invocations?.get("codex"))
        val asked = server.requests().single().second.url
        assertEquals("/repos/a" to "codex", asked.queryParameter("repo") to asked.queryParameter("provider"))
    }

    private fun file(size: Int): File = folder.newFile().apply { writeBytes(ByteArray(size) { 7 }) }

    private fun upload(file: File, onProgress: (Long) -> Unit = {}) = runBlocking {
        api().upload(file, "Straße 1.png", "image/png", onProgress)
    }

    @Test
    fun `an upload reports its progress and outlasts the usual limit`() {
        server.on("POST /api/uploads") {
            // Longer than this client's call timeout of half a second.
            MockResponse.Builder().body("""{"path":"/staging/1.png"}""").headersDelay(900, TimeUnit.MILLISECONDS).build()
        }
        val progress = mutableListOf<Long>()
        assertEquals("/staging/1.png", upload(file(300_000), progress::add))
        assertEquals(0L to 300_000L, progress.first() to progress.last())
        assertTrue(progress.size > 3 && progress == progress.sorted(), "$progress")
        val body = server.requests().single().second.body!!.utf8()
        assertTrue("""name="file"; filename="Straße 1.png"""" in body, body.take(200))
        assertTrue("Content-Type: image/png" in body)
    }

    @Test
    fun `every failed upload says why`() {
        fun problem(code: Int, body: String): UploadProblem {
            server.on("POST /api/uploads", code, body)
            return assertFailsWith<UploadException> { upload(file(10)) }.problem
        }
        assertEquals(UploadProblem.TooLarge, problem(413, refusal("file too large")))
        assertEquals(UploadProblem.Refused("no file"), problem(400, refusal("no file")))
        assertEquals(UploadProblem.Server(ServerProblem.ServerFailure(502)), problem(502, "bad gateway"))
        assertEquals(UploadProblem.Server(ServerProblem.NotShepherd), problem(200, "<html>hotel wifi</html>"))
        server.close()
        assertEquals(UploadProblem.Server(ServerProblem.Unreachable), assertFailsWith<UploadException> { upload(file(10)) }.problem)
    }

    @Test
    fun `the first commit of an empty repo can be refused`() {
        server.on("POST /api/repos/init-empty-commit", 409, refusal("no git identity"))
        val refused = assertFailsWith<RefusedException> { runBlocking { api().createFirstCommit("/repos/a", "main") } }
        assertEquals("no git identity", refused.reason)
    }

    @Test
    fun `a refusal about the machines names what is missing`() {
        val none = assertIs<StartProblem.Refused>(failure(422, """{"error":"no","code":"no_suitable_machine","missing":["xcode"],"together":false}"""))
        assertEquals(listOf(MachineRefusal.Missing("xcode")), none.machine?.missing)
        val clone = failure(502, """{"error":"clonerepo_failed_auth","code":"remote_clone_failed","host":{"instanceId":"m","name":"MacBook","platform":"macos"}}""")
        assertEquals("MacBook", assertIs<StartProblem.Refused>(clone).machine?.machine)
    }
}
