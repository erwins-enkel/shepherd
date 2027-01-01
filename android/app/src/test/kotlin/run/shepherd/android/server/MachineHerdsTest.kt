package run.shepherd.android.server

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.task.MemoryDrafts

/** The machines connected to a server, with the cases of `RemoteSessionParityTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class MachineHerdsTest {
    private val server = FakeShepherd()
    private val identified = mutableListOf<String>()
    private val connection =
        ServerConnection(
            ServerProfile(server.url),
            StoredCredential(TOKEN, "tok_1"),
            OkHttpClient(),
            MemoryChats(),
            MemoryDrafts(),
            FakePhone(),
            MemoryPush(),
            fakeVoice(),
            onIdentified = { identified += it.instance },
        )
    private val feed = connection.feed
    private val maps =
        listOf(
            "git",
            "activity",
            "working-blocked",
            "blocks",
            "claude-alive",
            "recaps",
            "gh-permission-requests",
            "shared-repo-requests",
            "reviews",
            "plan-gates",
            "queues",
            "review-feedback/pending",
        )
    private val lists = listOf("reviews/inflight", "plan-gates/inflight")

    @BeforeTest
    fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server.acceptEvents()
        for (route in maps + listOf("subagents", "background-busy")) server.on("GET /api/$route", 200, "{}")
        for (route in listOf("automerge", "manual-steps/outstanding", "drain", "epics/completed") + lists)
            server.on("GET /api/$route", 200, "[]")
        server.on("GET /api/sessions", 200, "[${sessionJson("own")},${mirrored("far")}]")
        server.on(
            "GET /api/settings",
            200,
            """{"repoRoot":"/repos","repoRootDisplay":"~/repos","firstRunPending":false,"defaultModel":"opus","defaultEffort":"high",
                "defaultAgentProvider":"claude","authMode":"subscription","operatorLanguage":"en"}""",
        )
    }

    @AfterTest
    fun stop() {
        connection.close()
        server.close()
        Dispatchers.resetMain()
    }

    private fun mirrored(id: String, machine: String = "mac", state: String = "connected", extra: String = "") =
        sessionJson(id).replaceFirst(
            "{",
            """{"host":{"instanceId":"$machine","name":"MacBook","platform":"macos"},"connection":{"state":"$state","since":5},$extra""",
        )

    /** Answers for the machine only; the server's own sessions get nothing. */
    private fun fromMachine(route: String, code: Int = 200, body: String) =
        server.onRequest("GET /api/$route") {
            if (it.url.queryParameter("host") == "mac") MockResponse(code = code, body = body)
            else MockResponse(body = if (route in lists) "[]" else "{}")
        }

    private fun await(what: String, condition: (FeedState) -> Boolean): FeedState = runBlocking {
        try {
            withTimeout(5_000) { feed.state.first(condition) }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            error("never $what: ${feed.state.value}")
        }
    }

    private fun socket(): ServerSocket {
        connection.follow(MutableStateFlow(AppPhase.Active))
        await("live") { it.live }
        return assertNotNull(server.sockets.poll(5, TimeUnit.SECONDS))
    }

    private val FeedState.mac
        get() = machines["mac"]

    @Test
    fun `a machine's permission requests are read and followed`() {
        fromMachine("gh-permission-requests", body = """{"far":{"id":"r1","permission":"workflows","reason":"CI","files":[],"createdAt":1}}""")
        val socket = socket()
        await("asked") { it.mac?.herd?.ghRequests?.get("far")?.id == "r1" && it.herd.ghRequests?.isEmpty() == true }
        socket.send("session:gh-permission-request", """{"id":"far","host":{"instanceId":"mac","name":"MacBook","platform":"macos"},"request":null}""")
        await("answered") { it.mac?.herd?.ghRequests?.isEmpty() == true }
    }

    private val blocked = """{"far":{"shape":"menu","question":"Which?","options":[],"tail":[]}}"""

    @Test
    fun `a machine's details are asked for by its name`() {
        fromMachine("blocks", body = blocked)
        socket()
        val state = await("blocked") { it.mac?.herd?.blocks?.isNotEmpty() == true }
        assertEquals(listOf("own"), state.herd.sessions.map { it.id })
        assertTrue(state.herd.blocks.isEmpty())
        assertEquals("MacBook", state.machineOf("far")?.host?.name)
        assertEquals(setOf("far"), state.herdOf("far").blocks.keys)
        assertNull(state.machineOf("own"))
    }

    @Test
    fun `a session that was moved to a machine is listed there at once`() {
        socket()
        runBlocking { feed.add(ShepherdJson.decodeFromString<Session>(mirrored("moved", machine = "new"))) }
        val state = feed.state.value
        assertEquals(listOf("own"), state.herd.sessions.map { it.id })
        assertEquals("new", state.machineOf("moved")?.host?.instanceId)
    }

    @Test
    fun `a failed read keeps what was known and says so, until it works again`() {
        fromMachine("blocks", body = blocked)
        val socket = socket()
        await("blocked") { it.mac?.herd?.blocks?.isNotEmpty() == true }
        fromMachine("blocks", 502, """{"error":"x","code":"machine_timeout"}""")
        val again = """{"instanceId":"mac","sessions":[${mirrored("far")}]}"""
        socket.send("remote:sessions", again)
        val stale = await("stale") { it.mac?.unread?.isNotEmpty() == true }
        assertEquals(setOf(MachinePart.Blocks), stale.mac?.unread)
        assertEquals(setOf("far"), stale.mac?.herd?.blocks?.keys)
        assertTrue(stale.live)
        fromMachine("blocks", body = "{}")
        socket.send("remote:sessions", again)
        await("fresh") { it.mac?.unread?.isEmpty() == true && it.mac?.herd?.blocks?.isEmpty() == true }
    }

    private fun list(state: String = "connected") = """{"instanceId":"mac","sessions":[${mirrored("far", state = state)}]}"""

    @Test
    fun `what its reviewers, its plan and its queue are at is read and followed`() {
        fromMachine("plan-gates", body = """{"far":{"sessionId":"far","planHash":"h","decision":"approved","summary":"","body":"","findings":[],
                "round":1,"cap":3,"approved":true,"plan":"","updatedAt":0}}""")
        fromMachine("plan-gates/inflight", body = """[{"id":"far","provider":"codex","model":null,"effort":null}]""")
        fromMachine("reviews/inflight", body = """[{"id":"far","provider":null,"model":null,"effort":null}]""")
        fromMachine("queues", body = """{"far":{"sessionId":"far","steps":[],"approved":false}}""")
        fromMachine("review-feedback/pending", body = """{"far":{"items":[],"autoPaused":true}}""")
        val socket = socket()
        val state = await("read") { it.mac?.current(*MachinePart.entries.toTypedArray()) == true }
        val herd = state.mac!!.herd
        assertEquals(setOf("far"), herd.planGates.keys)
        assertEquals(AgentProvider.codex, herd.planReviewRunning["far"]?.provider)
        assertEquals(setOf("far"), herd.criticRunning)
        assertEquals(setOf("far"), herd.queues?.keys)
        assertEquals(true, herd.reviewComments?.get("far")?.autoPaused)
        assertTrue(state.herd.planGates.isEmpty() && state.herd.queues?.isEmpty() == true)
        val host = """"host":{"instanceId":"mac","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":5}"""
        socket.send("queue:update", """{"sessionId":"far","steps":[],"approved":true,$host}""")
        socket.send("session:reviewing", """{"id":"far","reviewing":false,$host}""")
        await("followed") { it.mac!!.herd.queues?.get("far")?.approved == true && it.mac!!.herd.criticRunning.isEmpty() }
    }

    @Test
    fun `nothing counts as read while the machine is out of reach, or after that until it is read again`() {
        val socket = socket()
        await("read") { it.mac?.current(MachinePart.PlanGates) == true }
        socket.send("remote:sessions", list("disconnected"))
        await("out of reach") { it.mac?.disconnected == true && !it.mac!!.current(MachinePart.PlanGates) }
        fromMachine("plan-gates", 502, """{"error":"x","code":"machine_timeout"}""")
        socket.send("remote:sessions", list())
        val back = await("back") { it.mac?.current(MachinePart.Verdicts) == true && it.mac!!.unread.isNotEmpty() }
        assertFalse(back.mac!!.current(MachinePart.PlanGates))
    }

    private fun epic(parent: Long, machine: String = "mac") =
        """{"repoPath":"/r","parentIssueNumber":$parent,"parentTitle":"T","source":"native","children":[],"warnings":[],
            "run":{"repoPath":"/r","parentIssueNumber":$parent,"mode":"auto","status":"running"},
            "drain":{"repoPath":"/r","enabled":true,"paused":false,"reason":null,"detail":null,"queued":0,"inFlight":0,"max":1,"epicParent":$parent},
            "host":{"instanceId":"$machine","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":5}}"""

    private val FeedState.parents
        get() = remoteEpics.mapValues { (_, epics) -> epics.map { it.parentIssueNumber } }

    @Test
    fun `the epics machines lead are read, and each machine's are replaced as a whole`() {
        server.on("GET /api/remote-epics", 200, """{"epics":[${epic(1)},${epic(2)},${epic(3, "studio")}]}""")
        val socket = socket()
        assertEquals(mapOf("mac" to listOf(1L, 2L), "studio" to listOf(3L)), feed.state.value.parents)
        socket.send("remote:epics", """{"instanceId":"mac","epics":[${epic(4)}]}""")
        await("replaced") { it.parents == mapOf("mac" to listOf(4L), "studio" to listOf(3L)) }
        socket.send("remote:epics", """{"instanceId":"studio","epics":[]}""")
        await("removed") { it.parents == mapOf("mac" to listOf(4L)) }
        // Its last session ends, and the epic goes on.
        socket.send("remote:sessions", """{"instanceId":"mac","sessions":[]}""")
        assertEquals(mapOf("mac" to listOf(4L)), await("without sessions") { it.machines.isEmpty() }.parents)
    }

    @Test
    fun `a failed read keeps the epics that were known`() {
        server.on("GET /api/remote-epics", 200, """{"epics":[${epic(1)}]}""")
        val socket = socket()
        server.on("GET /api/remote-epics", 500, refusal("x"))
        server.on("GET /api/blocks", 200, blocked.replace("far", "own"))
        feed.refresh()
        await("refreshed") { it.herd.blocks.isNotEmpty() && !it.refreshing }
        assertEquals(mapOf("mac" to listOf(1L)), feed.state.value.parents)
        socket.send("remote:epics", """{"instanceId":"mac","epics":"x"}""")
        socket.send("session:status", """{"id":"own","status":"running"}""")
        await("still there") { it.session("own")?.status == SessionStatus.running }
        assertEquals(mapOf("mac" to listOf(1L)), feed.state.value.parents)
    }

    @Test
    fun `a server without epics of machines misses nothing`() {
        socket()
        assertTrue(feed.state.value.remoteEpics.isEmpty())
        assertFalse(feed.state.value.incomplete)
    }

    @Test
    fun `its frames change its sessions only`() {
        val socket = socket()
        val host = """"host":{"instanceId":"mac","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":5}"""
        socket.send("session:status", """{"id":"far","status":"blocked",$host}""")
        socket.send("session:shelved", """{"id":"far","shelved":true,$host}""")
        socket.send("session:new", mirrored("second"))
        socket.send("session:git", """{"id":"far","git":{"kind":"github","state":"open","checks":"success","deployConfigured":false},$host}""")
        val state = await("git") { it.mac?.herd?.git?.isNotEmpty() == true && it.mac?.herd?.sessions?.size == 2 }
        assertEquals(SessionStatus.blocked, state.session("far")?.status)
        assertEquals(true, state.session("far")?.shelved)
        assertEquals(listOf("own"), state.herd.sessions.map { it.id })
        assertTrue(state.herd.git.isEmpty())
        // What a view outside this list looks at didn't change.
        assertTrue(feed.news.value.isEmpty())
        socket.send("session:archived", """{"id":"far",$host}""")
        socket.send("session:archived", """{"id":"second",$host}""")
        await("empty") { it.machines.isEmpty() }
    }

    @Test
    fun `the whole list replaces the old one, and an empty one ends the machine`() {
        val socket = socket()
        socket.send("remote:sessions", """{"instanceId":"mac","sessions":[${mirrored("new")}]}""")
        assertEquals(listOf("new"), await("new") { it.session("new") != null }.mac?.herd?.sessions?.map { it.id })
        socket.send("remote:sessions", """{"instanceId":"mac","sessions":[${mirrored("new", state = "disconnected")}]}""")
        assertTrue(await("disconnected") { it.mac?.disconnected == true }.session("new") != null)
        socket.send("remote:sessions", """{"instanceId":"mac","sessions":[]}""")
        await("gone") { it.machines.isEmpty() }
    }

    @Test
    fun `a machine that hangs holds up neither the list nor a change`() {
        val go = CountDownLatch(1)
        for (route in maps + lists)
            server.onRequest("GET /api/$route") {
                if (it.url.queryParameter("host") != null) go.await(5, TimeUnit.SECONDS)
                MockResponse(body = if (route in lists) "[]" else "{}")
            }
        val socket = socket()
        socket.send("session:status", """{"id":"own","status":"running"}""")
        await("running") { it.session("own")?.status == SessionStatus.running }
        go.countDown()
    }

    @Test
    fun `a change during a read lands on top of its answer`() {
        val asked = CountDownLatch(1)
        val go = CountDownLatch(1)
        server.onRequest("GET /api/blocks") {
            if (it.url.queryParameter("host") == null) return@onRequest MockResponse(body = "{}")
            asked.countDown()
            go.await(5, TimeUnit.SECONDS)
            MockResponse(body = blocked)
        }
        val socket = socket()
        assertTrue(asked.await(5, TimeUnit.SECONDS))
        val host = """"host":{"instanceId":"mac","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":5}"""
        socket.send("session:block", """{"id":"far","block":null,$host}""")
        socket.send("session:status", """{"id":"far","status":"running",$host}""")
        await("running") { it.session("far")?.status == SessionStatus.running }
        go.countDown()
        socket.send("session:new", mirrored("marker"))
        val state = await("marker") { it.session("marker") != null }
        assertTrue(state.mac!!.herd.blocks.isEmpty())
        Thread.sleep(200)
        assertTrue(feed.state.value.mac!!.herd.blocks.isEmpty())
    }

    @Test
    fun `the server's own session wins over a mirrored one with the same id`() {
        server.on("GET /api/sessions", 200, "[${sessionJson("own")},${mirrored("own", extra = "")}]")
        socket()
        assertNull(feed.state.value.machineOf("own"))
        assertNull(feed.state.value.session("own")?.host)
    }

    @Test
    fun `requests for a session go to the machine they expect it on`() {
        server.on("GET /api/sessions/far/activity", 200, "[]")
        runBlocking {
            connection.sessionsOn("mac").activity("far")
            connection.sessionsOn(null).activity("far")
        }
        assertEquals(
            listOf("mac", null),
            server.requests().filter { it.first.endsWith("/activity") }.map { it.second.headers["X-Shepherd-Expected-Host"] },
        )
    }

    private fun instance(relay: String = "") =
        """{"instanceId":"me","name":"x","version":"3","federationApi":1,"platform":"linux","arch":"x64"$relay}"""

    private fun identity() = runBlocking { withTimeout(8_000) { connection.identity.state.first { it != null } } }

    @Test
    fun `a server says which one it is, and that is kept`() {
        server.on("GET /api/instance", 200, instance(""","pushRelay":true"""))
        socket()
        connection.check()
        assertEquals(Identity("me", relaysPush = true), identity())
        runBlocking { withTimeout(5_000) { while (identified.isEmpty()) kotlinx.coroutines.delay(10) } }
        assertEquals(listOf("me"), identified)
    }

    @Test
    fun `a server too old to say stays unknown and isn't asked again`() {
        connection.check()
        socket()
        server.awaitRequest("GET /api/instance")
        Thread.sleep(2_500)
        assertTrue(server.requests().none { it.first == "GET /api/instance" })
        assertNull(connection.identity.state.value)
    }

    @Test
    fun `a question that got no answer is asked again`() {
        server.on("GET /api/instance") { MockResponse.Builder().onResponseStart(mockwebserver3.SocketEffect.CloseSocket()).build() }
        connection.check()
        socket()
        server.awaitRequest("GET /api/instance")
        server.on("GET /api/instance", 200, instance())
        assertEquals(Identity("me", relaysPush = false), identity())
    }

    @Test
    fun `what is done to a mirrored session names its machine`() {
        val ok = """{"ok":true}"""
        for (route in listOf("POST /api/sessions/far/interrupt", "POST /api/sessions/far/go")) server.on(route, 200, ok)
        runBlocking {
            assertEquals(Written.Done(Unit), connection.actionsOn("mac").stop("far"))
            assertEquals(Written.Done(Unit), connection.actionsOn(null).stop("far"))
            assertEquals(Written.Done(Unit), connection.plansOn("mac").go("far", "abc", false))
            assertEquals(Written.Done(Unit), connection.plansOn(null).go("far", "abc", false))
        }
        val hosts = server.requests().filter { it.first.startsWith("POST") }.map { it.second.headers["X-Shepherd-Expected-Host"] }
        assertEquals(listOf("mac", null, "mac", null), hosts)
    }

    @Test
    fun `a session and one with its id on another machine have actions and plans of their own`() {
        assertTrue(connection.actions.of("far", "mac") === connection.actions.of("far", "mac"))
        assertTrue(connection.actions.of("far", "mac") !== connection.actions.of("far", null))
        assertTrue(connection.plans.of("far", "mac") !== connection.plans.of("far", "other"))
        socket()
        assertNull(connection.actions.of("far", "other").situation, "it runs elsewhere")
        assertEquals("far", connection.actions.of("far", "mac").situation?.session?.id)
    }
}
