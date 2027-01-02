package run.shepherd.android.server

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.take
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.machines.dispatchJson
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.task.MemoryDrafts
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.SpawnPhase
import run.shepherd.android.herd.session
import run.shepherd.android.epics.completedJson
import run.shepherd.android.herd.sessionJson

class SessionFeedTest {
    private val server = FakeShepherd()
    private val phase = MutableStateFlow(AppPhase.Active)
    private val connection =
        ServerConnection(ServerProfile(server.url), StoredCredential(TOKEN, "tok_1"), OkHttpClient(), MemoryChats(), MemoryDrafts(), FakePhone(), MemoryPush(), fakeVoice())
    private val feed = connection.feed

    private val maps =
        listOf("git", "activity", "reviews", "working-blocked", "blocks", "plan-gates", "recaps", "queues", "claude-alive", "review-feedback/pending", "holds", "gh-permission-requests", "shared-repo-requests", "subagents", "background-busy")
            .map { "GET /api/$it" }

    @BeforeTest
    fun setUp() {
        server.acceptEvents()
        sessions("s1", "s2")
        for (route in maps) server.on(route, 200, "{}")
        for (route in listOf("automerge", "manual-steps/outstanding", "drain", "epics/completed")) server.on("GET /api/$route", 200, "[]")
        for (route in listOf("reviews", "plan-gates")) server.on("GET /api/$route/inflight", 200, "[]")
        setup(pending = false)
    }

    private fun setup(pending: Boolean) =
        server.on(
            "GET /api/settings",
            200,
            """{"repoRoot":"/repos","repoRootDisplay":"~/repos","firstRunPending":$pending,"defaultModel":"opus","defaultEffort":"high",
                "defaultAgentProvider":"claude","authMode":"subscription","operatorLanguage":"en"}""",
        )

    @AfterTest
    fun stop() {
        connection.close()
        server.close()
    }

    private fun sessions(vararg ids: String) =
        server.on("GET /api/sessions", 200, ids.joinToString(",", "[", "]") { sessionJson(it) })

    private fun await(what: String, condition: (FeedState) -> Boolean): FeedState = runBlocking {
        try {
            withTimeout(5_000) { feed.state.first(condition) }
        } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
            error("never $what: ${feed.state.value}")
        }
    }

    private fun live(): Pair<ServerSocket, FeedState> {
        connection.follow(phase)
        val state = await("live") { it.live }
        return socket() to state
    }

    private fun socket() = assertNotNull(server.sockets.poll(5, TimeUnit.SECONDS), "no connection")

    private fun FeedState.ids() = herd.sessions.map { it.id }

    /** Holds one route's answer back until the latch opens. */
    private fun stall(route: String, code: Int, body: String): Pair<CountDownLatch, CountDownLatch> {
        val asked = CountDownLatch(1)
        val go = CountDownLatch(1)
        server.on(route) {
            asked.countDown()
            go.await(5, TimeUnit.SECONDS)
            MockResponse(code = code, body = body)
        }
        return asked to go
    }

    private fun CountDownLatch.arrive() = assertTrue(await(5, TimeUnit.SECONDS), "never asked")

    @Test
    fun `the list follows sessions that start, block and end`() {
        val (socket, first) = live()
        assertEquals(listOf("s1", "s2"), first.ids())
        assertFalse(first.incomplete)
        socket.send("session:new", sessionJson("s3"))
        await("three sessions") { it.ids() == listOf("s1", "s2", "s3") }
        socket.send("session:status", """{"id":"s3","status":"blocked"}""")
        await("blocked") { it.herd.sessions.last().status == SessionStatus.blocked }
        socket.send("session:archived", """{"id":"s1"}""")
        await("archived") { it.ids() == listOf("s2", "s3") }
    }

    private fun ask(id: String) = """{"id":"$id","permission":"workflows","reason":"CI","files":[],"createdAt":1}"""

    @Test
    fun `a permission request comes with the list and goes with its answer or its session`() {
        server.on("GET /api/gh-permission-requests", 200, """{"s1":${ask("r1")},"s2":${ask("r2")}}""")
        val (socket, _) = live()
        await("asked") { it.herd.ghRequests?.keys == setOf("s1", "s2") }
        socket.send("session:gh-permission-request", """{"id":"s1","request":null}""")
        await("answered") { it.herd.ghRequests?.keys == setOf("s2") }
        socket.send("session:gh-permission-request", """{"id":"s1","request":${ask("r3")}}""")
        await("replaced") { it.herd.ghRequests?.get("s1")?.id == "r3" }
        socket.send("session:archived", """{"id":"s2"}""")
        await("archived") { it.herd.ghRequests?.keys == setOf("s1") }
    }

    @Test
    fun `an answer during the read isn't undone by it`() {
        val (asked, go) = stall("GET /api/gh-permission-requests", 200, """{"s1":${ask("r1")}}""")
        connection.follow(phase)
        asked.arrive()
        val socket = socket()
        socket.send("session:gh-permission-request", """{"id":"s1","request":null}""")
        socket.send("session:status", """{"id":"s1","status":"blocked"}""")
        Thread.sleep(100)
        go.countDown()
        val state = await("live") { it.live }
        assertEquals(emptyMap(), state.herd.ghRequests)
    }

    @Test
    fun `a server without the newer routes leaves them unknown`() {
        for (route in listOf("gh-permission-requests", "shared-repo-requests", "subagents", "background-busy"))
            server.on("GET /api/$route", 404, refusal("not found"))
        val (socket, state) = live()
        assertFalse(state.incomplete)
        socket.send("session:background-busy", """{"id":"s1","busy":true}""")
        socket.send("session:status", """{"id":"s1","status":"done"}""")
        val herd = await("done") { it.herd.sessions.first().status == SessionStatus.done }.herd
        assertNull(herd.ghRequests)
        assertNull(herd.backgroundBusy)
    }

    @Test
    fun `grants, subagents, background work and speed follow their events`() {
        val (socket, _) = live()
        val by = """"grantedAt":1,"grantedBy":"operator""" + "\""
        socket.send("session:gh-grants", """{"id":"s1","ghGrants":[{"permission":"workflows",$by}]}""")
        socket.send("session:shared-repo-grants", """{"id":"s1","sharedRepoGrants":[{"repo":"a/b",$by}]}""")
        socket.send("session:subagents", """{"id":"s1","subagents":[{"agentId":"x","agentType":"Explore","startedAt":1}]}""")
        socket.send("session:codex-speed", """{"id":"s1","codexSpeed":"fast"}""")
        socket.send("session:background-busy", """{"id":"s1","busy":true}""")
        val herd = await("busy") { it.herd.backgroundBusy?.get("s1") == true }.herd
        val session = herd.sessions.first()
        assertEquals(1, session.ghGrants?.size)
        assertEquals("a/b", session.sharedRepoGrants?.single()?.repo)
        assertEquals("fast", session.codexSpeed?.value)
        assertEquals("Explore", herd.subagents?.get("s1")?.single()?.agentType)
        assertEquals(SessionStatus.running, herd.shown(session))
    }

    @Test
    fun `what concerns the server itself is passed on`() = runBlocking {
        val (socket, _) = live()
        val seen = async(Dispatchers.Default) { withTimeout(5_000) { feed.serverFrames.take(3).toList() } }
        while (!seen.isCompleted) {
            socket.send("herdr-update:log", """{"line":"a"}""")
            delay(20)
        }
        assertEquals(setOf("herdr-update:log"), seen.await().map { it.name }.toSet())
    }

    @Test
    fun `a session this phone created is listed at once, and once`() = runBlocking {
        val (socket, _) = live()
        feed.add(session("s3"))
        assertEquals(listOf("s1", "s2", "s3"), feed.state.value.ids())
        socket.send("session:new", sessionJson("s3"))
        socket.send("session:status", """{"id":"s3","status":"blocked"}""")
        await("announced") { it.herd.sessions.last().status == SessionStatus.blocked }
        assertEquals(listOf("s1", "s2", "s3"), feed.state.value.ids())
    }

    @Test
    fun `the progress of a start is passed on, and nonsense isn't`() = runBlocking {
        val (socket, _) = live()
        val seen = async(Dispatchers.Default) { withTimeout(5_000) { feed.spawns.first() } }
        while (!seen.isCompleted) {
            socket.send("spawn:progress", """{"spawnId":7}""")
            socket.send("spawn:progress", """{"spawnId":"a","phase":"worktree","startedAt":1,"completed":[]}""")
            delay(20)
        }
        assertEquals("a" to SpawnPhase.worktree, seen.await().run { spawnId to phase })
        assertTrue(feed.state.value.live)
    }

    @Test
    fun `what changed outside the list is counted`() = runBlocking {
        val (socket, _) = live()
        assertEquals(emptyMap(), feed.news.value)
        repeat(2) { socket.send("upnext:changed", """{"version":"a","computedAt":1}""") }
        socket.send("session:status", """{"id":"s1","status":"blocked"}""")
        socket.send("session:archived", """{"id":"s1"}""")
        val news = withTimeout(5_000) { feed.news.first { SessionFeed.SESSION_ARCHIVED in it } }
        assertEquals(mapOf("upnext:changed" to 2L, "session:archived" to 1L), news)
    }

    @Test
    fun `the socket opens before anything is read`() {
        live()
        assertEquals("GET /events", server.requests().first().first)
    }

    @Test
    fun `a change during a read lands on top of its answer`() {
        val (asked, go) = stall("GET /api/sessions", 200, "[${sessionJson("s1")},${sessionJson("s2")}]")
        connection.follow(phase)
        val socket = socket()
        asked.arrive()
        socket.send("session:archived", """{"id":"s1"}""")
        socket.send("session:new", sessionJson("s3"))
        socket.send("session:status", """{"id":"s2","status":"running"}""")
        socket.send("session:git", """{"id":"s3","git":{"state":"merged","checks":"success","deployConfigured":false}}""")
        // Proof that the frames are through: they are worked off in order.
        socket.send("session:hold", """{"id":"s2"}""")
        server.requests()
        val deadline = System.nanoTime() + 5_000_000_000
        while (server.requests().none { it.first == "GET /api/blocks" } && System.nanoTime() < deadline) Thread.sleep(10)
        go.countDown()
        val state = await("live") { it.live }
        assertEquals(listOf("s2", "s3"), state.ids(), "an archived session doesn't come back")
        assertEquals(SessionStatus.running, state.herd.sessions.first().status)
        assertEquals(PrState.merged, state.herd.git["s3"]?.state)
    }

    @Test
    fun `nothing is shown until the first reads are through`() {
        val (asked, go) = stall("GET /api/git", 200, "{}")
        connection.follow(phase)
        asked.arrive()
        Thread.sleep(200)
        assertEquals(FeedState(), feed.state.value, "without pull requests the groups would be wrong")
        go.countDown()
        await("live") { it.live }
    }

    @Test
    fun `a failed first load is an error, not an empty list, and recovers by itself`() {
        server.on("GET /api/sessions", 500)
        connection.follow(phase)
        val failed = await("failed") { it.problem != null }
        assertEquals(ServerProblem.ServerFailure(500), failed.problem)
        assertFalse(failed.loaded)
        sessions("s1")
        assertEquals(listOf("s1"), await("live") { it.live }.ids())
        assertNull(feed.state.value.problem)
    }

    @Test
    fun `events behind a failed first load don't turn it into an empty list`() {
        val (asked, go) = stall("GET /api/sessions", 500, "")
        connection.follow(phase)
        val socket = socket()
        asked.arrive()
        // More than the feed works off at once, so some are still waiting when the read fails.
        val sender = thread {
            repeat(20_000) {
                if (it == 5_000) go.countDown()
                socket.send("session:working-blocked", """{"id":"s$it","working":true}""")
            }
        }
        await("failed") { it.problem != null }
        assertNull(
            runBlocking { withTimeoutOrNull(500) { feed.state.first { it.loaded } } },
            "sessions that were never read",
        )
        sender.join()
    }

    @Test
    fun `sessions of connected machines stay apart from the server's own`() {
        val host = """"host":{"instanceId":"m1","name":"MacBook","platform":"macos"},"connection":{"state":"connected","since":1},"""
        val remote = sessionJson("far").replaceFirst("{", "{$host")
        server.on("GET /api/sessions", 200, "[${sessionJson("s1")},$remote]")
        val (socket, first) = live()
        assertEquals(listOf("s1"), first.ids())
        socket.send("session:status", """{"id":"far","status":"blocked"}""")
        socket.send("session:new", sessionJson("s2"))
        val state = await("new") { it.ids().size > 1 }
        assertEquals(listOf("s1", "s2"), state.ids())
        assertEquals(listOf("far"), state.machines.getValue("m1").herd.sessions.map { it.id })
    }

    @Test
    fun `losing the server keeps the list, marks it and recovers with fresh data`() {
        val (socket, _) = live()
        server.on("GET /events", 503)
        socket.web.close(1001, null)
        val lost = await("offline") { it.problem != null }
        assertFalse(lost.live)
        assertNotNull(lost.lastContact)
        assertEquals(listOf("s1", "s2"), lost.ids())
        sessions("s2", "s9")
        server.acceptEvents()
        val back = await("live again") { it.live }
        assertEquals(listOf("s2", "s9"), back.ids())
        assertNull(back.problem)
    }

    @Test
    fun `a missing detail is named and keeps its last value`() {
        server.on("GET /api/git", 404)
        val (_, first) = live()
        assertTrue(first.incomplete)
        assertEquals(listOf("s1", "s2"), first.ids())
        server.on("GET /api/git", 200, """{"s1":{"state":"open","checks":"success","deployConfigured":false}}""")
        feed.refresh()
        await("complete") { !it.incomplete && !it.refreshing }
        server.on("GET /api/git", 500)
        feed.refresh()
        await("refreshing") { it.refreshing }
        val after = await("done") { !it.refreshing }
        assertEquals(PrState.`open`, after.herd.git["s1"]?.state)
        assertTrue(after.live && !after.incomplete)
    }

    @Test
    fun `a server that isn't set up says so until it is`() {
        setup(pending = true)
        val (_, first) = live()
        assertTrue(first.herd.setupPending)
        setup(pending = false)
        feed.refresh()
        assertFalse(await("set up") { !it.herd.setupPending }.incomplete)
    }

    @Test
    fun `not knowing whether the server is set up is a gap`() {
        server.on("GET /api/settings", 500)
        val (_, first) = live()
        assertTrue(first.incomplete)
        assertFalse(first.herd.setupPending)
    }

    @Test
    fun `pulling reads everything again, and connects at once when offline`() {
        val (socket, _) = live()
        sessions("s7")
        feed.refresh()
        await("refreshed") { it.ids() == listOf("s7") && !it.refreshing }
        server.on("GET /events", 503)
        socket.web.close(1001, null)
        await("offline") { it.problem != null }
        server.acceptEvents()
        feed.refresh()
        await("live") { it.live && !it.refreshing }
    }

    @Test
    fun `a held session has its block read again`() {
        val (socket, _) = live()
        server.on("GET /api/blocks", 200, """{"s1":{"shape":"menu","options":[],"tail":[]}}""")
        socket.send("held:changed", """{"count":1}""")
        await("blocked") { "s1" in it.herd.blocks }
    }

    @Test
    fun `a hold follows its event, also one that comes during the read`() {
        val (asked, go) = stall("GET /api/holds", 200, """{"s1":{"code":"ci-red"},"s2":{"code":"halted-error"}}""")
        connection.follow(phase)
        asked.arrive()
        val socket = socket()
        socket.send("session:hold", """{"id":"s1","hold":{"code":"login-request","params":{"host":"example.com"}}}""")
        socket.send("session:status", """{"id":"s1","status":"blocked"}""")
        Thread.sleep(100)
        go.countDown()
        val first = await("read") { it.live && it.herd.holds != null }
        assertEquals(listOf(HoldCode.loginMinusRequest, HoldCode.haltedMinusError), listOf("s1", "s2").map { first.herd.holds?.get(it)?.code })
        socket.send("session:hold", """{"id":"s2","hold":null}""")
        await("cleared") { it.herd.holds?.keys == setOf("s1") }
    }

    @Test
    fun `holds that can't be read are named, at first and later`() {
        server.on("GET /api/holds", 404)
        val (_, first) = live()
        assertEquals(setOf(FeedPart.Holds), first.unread)
        assertNull(first.herd.holds)
        assertFalse(first.incomplete, "the groups and badges don't need them")
        server.on("GET /api/holds", 200, """{"s1":{"code":"halted-error"}}""")
        feed.refresh()
        await("read") { it.unread.isEmpty() && !it.refreshing }
        server.on("GET /api/holds", 500)
        feed.refresh()
        val after = await("unread") { FeedPart.Holds in it.unread && !it.refreshing }
        assertEquals(setOf("s1"), after.herd.holds?.keys)
    }

    private val comment =
        """{"id":"c1","kind":"ic","author":"r1","isBot":false,"body":"","createdAt":1,"status":"pending","sentAt":null,"sentBy":null}"""

    @Test
    fun `comments that were sent during a read don't come back with its answer`() {
        val (socket, _) = live()
        val (asked, go) =
            stall("GET /api/review-feedback/pending", 200, """{"s1":{"items":[$comment],"autoPaused":false}}""")
        feed.refresh()
        asked.arrive()
        socket.send("session:review-feedback", """{"id":"s1","pending":[],"autoPaused":false}""")
        // Proof that the frame is through.
        socket.send("session:status", """{"id":"s1","status":"blocked"}""")
        await("blocked") { it.herd.sessions.first().status == SessionStatus.blocked }
        go.countDown()
        assertEquals(emptyMap(), await("read") { !it.refreshing }.herd.reviewComments)
    }

    @Test
    fun `comments stay when reading them fails, and are unknown until it works once`() {
        server.on("GET /api/review-feedback/pending", 500)
        val (_, first) = live()
        assertNull(first.herd.reviewComments)
        assertFalse(first.incomplete, "the list doesn't show them")
        server.on("GET /api/review-feedback/pending", 200, """{"s1":{"items":[$comment],"autoPaused":false}}""")
        feed.refresh()
        await("comments") { it.herd.reviewComments?.size == 1 && !it.refreshing }
        server.on("GET /api/review-feedback/pending", 500)
        feed.refresh()
        await("refreshing") { it.refreshing }
        assertEquals(setOf("s1"), await("done") { !it.refreshing }.herd.reviewComments?.keys)
    }

    @Test
    fun `owed steps are read again when one was ticked`() {
        val (socket, _) = live()
        val record =
            """{"sessionId":"s1","desig":"T","repoPath":"/a","prNumber":7,"prTitle":"Ship","steps":[],"trackingIssueUrl":null,
                "trackingIssueNumber":null,"createdAt":1,"updatedAt":1,"clearedAt":null}"""
        server.on("GET /api/manual-steps/outstanding", 200, "[$record]")
        socket.send("post-merge-steps:changed", "{}")
        await("owed") { it.herd.owedSteps?.keys == setOf("s1") }
    }

    @Test
    fun `a broken frame doesn't end the list`() {
        val (socket, _) = live()
        socket.send("session:status", """{"id":"s1","status":{}}""")
        socket.send("session:new", """{"id":"s8"}""")
        socket.send("session:renamed", """{"id":"s1","name":"still here"}""")
        await("renamed") { it.herd.sessions.first().name == "still here" }
    }

    @Test
    fun `the socket is open only while the app is visible, and presence says whether it is in use`() {
        fun presence(active: Boolean) = """{"type":"presence","active":$active}"""
        phase.value = AppPhase.Background
        connection.follow(phase)
        assertNull(server.sockets.poll(200, TimeUnit.MILLISECONDS), "nothing in the background")
        phase.value = AppPhase.Visible
        val first = socket()
        assertEquals(presence(false), first.received.poll(5, TimeUnit.SECONDS))
        phase.value = AppPhase.Active
        assertEquals(presence(true), first.received.poll(5, TimeUnit.SECONDS))
        await("live") { it.live }
        server.requests()
        phase.value = AppPhase.Background
        val hidden = await("paused") { !it.live }
        assertNull(hidden.problem)
        assertEquals(listOf("s1", "s2"), hidden.ids())
        assertTrue(server.requests().isEmpty())
        phase.value = AppPhase.Active
        assertEquals(presence(true), socket().received.poll(5, TimeUnit.SECONDS))
        await("live") { it.live }
        assertEquals(1, server.requests().count { it.first == "GET /api/sessions" }, "one round per return")
    }

    @Test
    fun `a refused token ends the sign-in, from a read or the socket`() {
        for (route in listOf("GET /api/sessions", "GET /api/git", "GET /events")) {
            val other = ServerConnection(connection.profile, connection.credential, OkHttpClient(), MemoryChats(), MemoryDrafts(), FakePhone(), MemoryPush(), fakeVoice())
            setUp()
            server.on(route, 401, refusal("unauthorized"))
            other.follow(phase)
            runBlocking { withTimeout(5_000) { other.state.first { it == ServerState.SignInExpired } } }
            other.close()
        }
    }

    @Test
    fun `a list that gets through repeats a check that failed before the network was up`() {
        server.on("GET /api/me", 502)
        runBlocking { connection.check().join() }
        assertEquals(ServerState.Failed(ServerProblem.ServerFailure(502)), connection.state.value)
        server.on("GET /api/me", 200, """{"authenticated":true}""")
        server.acceptPush()
        live()
        runBlocking { withTimeout(5_000) { connection.state.first { it is ServerState.Reachable } } }
        // Push starts with it.
        server.awaitRequest("GET /api/push/vapid")
    }

    @Test
    fun `a finished epic is listed at once and read again for what its frame leaves out`() {
        val (socket, _) = live()
        server.on("GET /api/epics/completed", 200, "[${completedJson(landing = """"landingReady":true,""")}]")
        socket.send("epic:completed", completedJson())
        await("listed and ready") { it.herd.completedEpics?.singleOrNull()?.landingReady == true }
        assertEquals(1, feed.news.value[SessionFeed.EPIC_COMPLETED])
    }

    @Test
    fun `only what isn't settled is listed as waiting, and an old server has none`() {
        server.on("GET /api/remote-dispatches", 200, """{"dispatches":[${dispatchJson()},${dispatchJson("d2", "started", null)}]}""")
        val (socket, first) = live()
        assertEquals(listOf("d1"), first.herd.dispatches.map { it.id })
        socket.send("remote:dispatch", dispatchJson("d3"))
        await("the new one") { state -> state.herd.dispatches.map { it.id } == listOf("d1", "d3") }
        server.on("GET /api/remote-dispatches", 500)
        feed.refresh()
        await("read again") { !it.refreshing }
        assertEquals(listOf("d1", "d3"), feed.state.value.herd.dispatches.map { it.id }, "a failure is not an empty list")
        server.on("GET /api/remote-dispatches", 404)
        feed.rereadDispatches()
        assertFalse(await("none") { it.herd.dispatches.isEmpty() }.incomplete)
    }
}
