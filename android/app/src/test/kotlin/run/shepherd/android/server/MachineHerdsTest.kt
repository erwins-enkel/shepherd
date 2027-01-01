package run.shepherd.android.server

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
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
    private val details = listOf("git", "activity", "working-blocked", "blocks", "claude-alive", "recaps", "gh-permission-requests", "shared-repo-requests")

    @BeforeTest
    fun setUp() {
        server.acceptEvents()
        for (route in details + listOf("reviews", "plan-gates", "queues", "review-feedback/pending", "subagents", "background-busy")) server.on("GET /api/$route", 200, "{}")
        for (route in listOf("automerge", "manual-steps/outstanding", "drain", "epics/completed", "reviews/inflight", "plan-gates/inflight"))
            server.on("GET /api/$route", 200, "[]")
        server.on("GET /api/sessions", 200, "[${sessionJson("own")},${mirrored("far")}]")
    }

    @AfterTest
    fun stop() {
        connection.close()
        server.close()
    }

    private fun mirrored(id: String, machine: String = "mac", state: String = "connected", extra: String = "") =
        sessionJson(id).replaceFirst(
            "{",
            """{"host":{"instanceId":"$machine","name":"MacBook","platform":"macos"},"connection":{"state":"$state","since":5},$extra""",
        )

    /** Answers for the machine only; the server's own sessions get nothing. */
    private fun fromMachine(route: String, code: Int = 200, body: String) =
        server.onRequest("GET /api/$route") {
            if (it.url.queryParameter("host") == "mac") MockResponse(code = code, body = body) else MockResponse(body = "{}")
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

    @Test
    fun `its frames change its sessions only`() {
        val socket = socket()
        val host = """"host":{"instanceId":"mac","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":5}"""
        socket.send("session:status", """{"id":"far","status":"blocked",$host}""")
        socket.send("session:new", mirrored("second"))
        socket.send("session:git", """{"id":"far","git":{"kind":"github","state":"open","checks":"success","deployConfigured":false},$host}""")
        val state = await("git") { it.mac?.herd?.git?.isNotEmpty() == true && it.mac?.herd?.sessions?.size == 2 }
        assertEquals(SessionStatus.blocked, state.session("far")?.status)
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
        val hang: (RecordedRequest) -> MockResponse = {
            if (it.url.queryParameter("host") != null) go.await(5, TimeUnit.SECONDS)
            MockResponse(body = "{}")
        }
        for (route in details) server.onRequest("GET /api/$route", hang)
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
}
