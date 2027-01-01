package run.shepherd.android.client

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertIs
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.OkHttpClient
import retrofit2.HttpException
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.HerdrState
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus

class GeneratedClientTest {
    private val server = MockWebServer()

    @BeforeTest fun start() = server.start()

    @AfterTest fun stop() = server.close()

    private val api by lazy { shepherdApi(server.url("/"), OkHttpClient()) }
    private val request =
        CreateSessionRequest(repoPath = "/repos/demo", baseBranch = "main", prompt = "do the thing")

    private fun answer(code: Int, body: String) =
        server.enqueue(
            MockResponse.Builder()
                .code(code)
                .setHeader("content-type", "application/json")
                .body(body)
                .build(),
        )

    @Test
    fun `a session with an unknown status, field and enum value still decodes`() {
        val session = ShepherdJson.decodeFromString<Session>(sessionJson(status = "hibernating"))

        assertEquals("s1", session.id)
        assertEquals(SessionStatus.unknown_default_open_api, session.status)
        assertEquals(HerdrState.working, session.lastState)
        assertEquals(Session.PlanPhase.unknown_default_open_api, session.planPhase)
    }

    @Test
    fun `one unknown status does not lose the rest of a list`() {
        val list = "[${sessionJson("hibernating")},${sessionJson("running")}]"

        assertEquals(
            listOf(SessionStatus.unknown_default_open_api, SessionStatus.running),
            ShepherdJson.decodeFromString<List<Session>>(list).map { it.status },
        )
    }

    @Test
    fun `a map of enum values is a map`() {
        val filter =
            """{"scope":"all","forks":"all","hiddenLabels":[],"hideActive":false,"hideSubIssues":true,
                "hideBlocked":true,"repoOverrides":{"/repos/a":"mine"}}"""

        assertEquals(
            mapOf("/repos/a" to "mine"),
            ShepherdJson.decodeFromString<IssueFilterSettings>(filter).repoOverrides,
        )
    }

    @Test
    fun `millisecond timestamps keep their value`() {
        val session = ShepherdJson.decodeFromString<Session>(sessionJson("running"))

        assertEquals(1_798_700_000_000, session.createdAt)
    }

    @Test
    fun `createSession 201 is the created session`() = runBlocking {
        answer(201, sessionJson("running"))

        val result = api.createSessionResult(request, idempotencyKey = "key-1")

        assertEquals("s1", assertIs<CreateSessionResult.Created>(result).session.id)
        val sent = server.takeRequest()
        assertEquals("POST /api/sessions", "${sent.method} ${sent.url.encodedPath}")
        assertEquals("key-1", sent.headers["Idempotency-Key"])
        assertEquals(
            """{"repoPath":"/repos/demo","baseBranch":"main","prompt":"do the thing"}""",
            sent.body?.utf8(),
            "unset options must not be sent",
        )
    }

    @Test
    fun `createSession 200 is a held task`() = runBlocking {
        answer(200, """{"held":true,"id":"h1","count":2,"reason":"brand-new-reason"}""")

        val held = assertIs<CreateSessionResult.Held>(api.createSessionResult(request)).task

        assertEquals("h1", held.id)
        assertEquals(2, held.count)
    }

    @Test
    fun `createSession never turns an error or an undocumented success into a result`() {
        answer(409, """{"error":"name taken"}""")
        assertFailsWith<HttpException> { runBlocking { api.createSessionResult(request) } }

        answer(202, sessionJson("running"))
        assertFailsWith<SerializationException> { runBlocking { api.createSessionResult(request) } }
    }

    @Test
    fun `recommendations that were never computed are an answer without a body`() = runBlocking<Unit> {
        answer(200, "null")
        val never = api.peekUpNext()
        assertEquals(200 to null, never.code() to never.body())

        answer(200, """{"generatedAt":5,"sections":[],"repoCount":1,"fallback":null,"failedRepoCount":0}""")
        assertEquals(5, api.peekUpNext().body()?.generatedAt)

        answer(200, "<html>")
        assertFailsWith<SerializationException> { runBlocking { api.peekUpNext() } }
    }

    @Test
    fun `an epic's settings can be cleared and its flags go out as the server reads them`() = runBlocking {
        answer(200, """{"ok":true}""")

        api.patchEpicRun(
            "/repos/demo",
            7,
            EpicRunPatch(status = EpicRunPatch.Status.running, model = JsonPrimitive("opus"), machine = JsonNull),
            DefaultApi.RequeueLeaderPatchEpicRun._1,
            DefaultApi.NoSupersedePatchEpicRun._1,
        )

        val sent = server.takeRequest()
        assertEquals("repo=/repos/demo&parent=7&requeueLeader=1&noSupersede=1", sent.url.query)
        assertEquals("""{"status":"running","model":"opus","machine":null}""", sent.body?.utf8())
    }

    private fun sessionJson(status: String) =
        """
        {"id":"s1","desig":"TASK-01","name":"session","prompt":"do the thing",
         "repoPath":"/repos/demo","baseBranch":"main","branch":null,"worktreePath":"/repos/demo-s1",
         "isolated":false,"herdrSession":"h","herdrAgentId":"a","claudeSessionId":"c","model":null,
         "effort":null,"readyToMerge":false,"mergingSince":null,"autopilotEnabled":null,
         "autopilotPaused":false,"autopilotComplete":false,"planGateEnabled":null,
         "planPhase":"from-the-future","autoMergeEnabled":null,"auto":false,"issueNumber":null,
         "sandboxApplied":null,"status":"$status","lastState":"working",
         "createdAt":1798700000000,"updatedAt":1798700000001,"archivedAt":null,
         "archiveReason":null,"haltReason":null,"haltedAt":null,"manualSteps":[],
         "fieldFromTheFuture":{"nested":[1,2]}}
        """
}
