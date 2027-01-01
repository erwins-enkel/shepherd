package run.shepherd.android.push

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertTrue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.api.models.PushCategories
import run.shepherd.android.api.models.PushEndpointRequest
import run.shepherd.android.api.models.PushPrefsRequest
import run.shepherd.android.api.models.PushSubscriptionRequest
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.Identity
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.refusal

class PushRegistrationTest {
    private val server = FakeShepherd()
    private val phone = FakePhone()
    private val store = MemoryPush()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val profile = UUID.randomUUID()
    private val visible = MutableStateFlow(false)
    private val reachable = MutableStateFlow(true)
    private var expired = false

    init {
        phone.onRegister = { _, _ -> push.arrived(address("e1")) }
        server.acceptPush()
    }

    private val push by lazy { registration() }

    private fun registration(limit: Duration = 5.seconds) =
        PushRegistration(profile, shepherdApi(server.url, OkHttpClient()), phone, store, scope, limit) { expired = true }

    @AfterTest
    fun stop() {
        scope.cancel()
        server.close()
    }

    private fun address(name: String) = PushAddress("https://fcm.example/$name", "pub", "auth")

    private fun PushRegistration.await(condition: (PushState) -> Boolean) = runBlocking {
        withTimeout(5_000) { state.first(condition) }
    }

    private fun active() =
        push.run {
            follow(visible, reachable)
            visible.value = true
            await { it is PushState.Active } as PushState.Active
        }

    private fun posts() = server.requests().filter { it.first.startsWith("POST") }.map { "${it.first.substringAfterLast('/')} ${it.second.body?.utf8()}" }

    @Test
    fun `registers once the app is visible and the server answers`() {
        reachable.value = false
        push.follow(visible, reachable)
        visible.value = true
        Thread.sleep(100)
        assertTrue(server.requests().isEmpty())
        reachable.value = true
        assertEquals(ALL, assertIs<PushState.Active>(push.await { it is PushState.Active }).categories)
        assertEquals(listOf("register KEY"), phone.calls.toList())
        assertEquals(
            listOf("""subscribe {"endpoint":"https://fcm.example/e1","keys":{"p256dh":"pub","auth":"auth"},"locale":"en"}"""),
            posts(),
        )
    }

    @Test
    fun `says why it can't register`() {
        val cases =
            listOf<Pair<() -> Unit, PushState>>(
                { phone.hasGoogleServices = false } to PushState.NoGoogleServices,
                { phone.hasGoogleServices = true; phone.canNotify = false } to PushState.Blocked,
                { phone.canNotify = true; server.on("GET /api/push/vapid", 200, """{"publicKey":null}""") } to PushState.ServerWithoutPush,
                { server.on("GET /api/push/vapid", 200, """{"publicKey":"broken"}""") } to PushState.ServerWithoutPush,
                { server.on("GET /api/push/vapid", 502) } to PushState.Failed(PushProblem.Server(ServerProblem.ServerFailure(502))),
                { server.acceptPush(); phone.onRegister = { _, _ -> push.refused() } } to PushState.Failed(PushProblem.NoAddress),
            )
        for ((prepare, expected) in cases) {
            prepare()
            // Finished with the last attempt, so that this one counts.
            runBlocking { withTimeout(5_000) { while (push.state.value != expected) { push.refresh(); kotlinx.coroutines.delay(10) } } }
        }
        assertTrue(posts().isEmpty())
    }

    @Test
    fun `Google may stay silent, and a late address still counts`() {
        phone.onRegister = null
        val push = registration(limit = 50.milliseconds)
        push.refresh()
        push.await { it == PushState.Failed(PushProblem.NoAddress) }
        push.arrived(address("late"))
        push.await { it is PushState.Active }
        assertEquals(setOf(address("late").endpoint), store.endpoints(profile))
    }

    @Test
    fun `a late address counts after a restart too, when it is the stored one`() {
        phone.onRegister = null
        store.save(profile, setOf(address("e1").endpoint))
        val push = registration(limit = 50.milliseconds)
        push.refresh()
        push.await { it == PushState.Failed(PushProblem.NoAddress) }
        push.arrived(address("e1"))
        push.await { it is PushState.Active }
        // The first one only finds out whether the server still knows the endpoint.
        assertEquals(listOf("prefs", "subscribe"), posts().map { it.substringBefore(' ') })
    }

    @Test
    fun `a permission given later registers`() {
        phone.canNotify = false
        push.follow(visible, reachable)
        visible.value = true
        push.await { it == PushState.Blocked }
        visible.value = false
        phone.canNotify = true
        Thread.sleep(50)
        visible.value = true
        push.await { it is PushState.Active }
    }

    @Test
    fun `coming back registers again only for another language`() {
        active()
        server.requests()
        push.refresh()
        Thread.sleep(100)
        assertEquals(listOf("GET /api/push/prefs"), server.requests().map { it.first })
        phone.language = "de"
        push.refresh()
        assertTrue("\"locale\":\"de\"" in server.awaitRequest("POST /api/push/subscribe"))
    }

    @Test
    fun `categories changed in the web are read again and kept by the next choice`() {
        active()
        server.on("GET /api/push/prefs", 200, """{"categories":{"agent":true,"reviews":true,"ci":false}}""")
        push.refresh()
        val changed = push.await { it is PushState.Active && !it.categories.ci } as PushState.Active
        server.requests()
        push.setCategories(changed.categories.copy(reviews = false))
        assertTrue(""""categories":{"agent":true,"reviews":false,"ci":false}""" in server.awaitRequest("POST /api/push/prefs"))
    }

    private val rows = ConcurrentHashMap<String, PushCategories>()

    /** Keeps the choice per endpoint, as the real server: all on for a new or unknown one. */
    private fun keepRows() {
        val ok = mockwebserver3.MockResponse(code = 200, body = OK)
        server.onRequest("GET /api/push/prefs") {
            val categories = rows[it.url.queryParameter("endpoint")] ?: ALL
            mockwebserver3.MockResponse(code = 200, body = """{"categories":${ShepherdJson.encodeToString(categories)}}""")
        }
        server.onRequest("POST /api/push/subscribe") {
            rows.putIfAbsent(ShepherdJson.decodeFromString<PushSubscriptionRequest>(it.body!!.utf8()).endpoint, ALL)
            ok
        }
        server.onRequest("POST /api/push/unsubscribe") {
            rows.remove(ShepherdJson.decodeFromString<PushEndpointRequest>(it.body!!.utf8()).endpoint)
            ok
        }
        server.onRequest("POST /api/push/prefs") {
            val request = ShepherdJson.decodeFromString<PushPrefsRequest>(it.body!!.utf8())
            if (rows.replace(request.endpoint, request.categories) != null) ok
            else mockwebserver3.MockResponse(code = 404, body = refusal("no subscription for endpoint"))
        }
    }

    private fun awaitRows(expected: Map<String, PushCategories>) = runBlocking {
        withTimeout(5_000) { while (rows.toMap() != expected || push.state.value !is PushState.Active) kotlinx.coroutines.delay(10) }
    }

    private val quiet = ALL.copy(ci = false)

    @Test
    fun `a new address takes the choice along, also one made in the web`() {
        keepRows()
        active()
        rows[address("e1").endpoint] = quiet
        push.arrived(address("e2"))
        awaitRows(mapOf(address("e2").endpoint to quiet))
        push.await { it == PushState.Active(quiet) }
    }

    @Test
    fun `a new address takes the choice along when the server has already dropped the old one`() {
        keepRows()
        active()
        push.setCategories(quiet)
        push.await { it == PushState.Active(quiet) }
        rows.clear()
        push.arrived(address("e2"))
        awaitRows(mapOf(address("e2").endpoint to quiet))
    }

    @Test
    fun `a move that was cut short still brings the choice along`() {
        keepRows()
        active()
        rows[address("e1").endpoint] = quiet
        // The old row is gone, but the answer never came.
        server.onRequest("POST /api/push/unsubscribe") {
            rows.remove(address("e1").endpoint)
            mockwebserver3.MockResponse(code = 502)
        }
        push.arrived(address("e2"))
        push.await { it is PushState.Failed }
        keepRows()
        phone.onRegister = { _, _ -> push.arrived(address("e2")) }
        push.refresh()
        awaitRows(mapOf(address("e2").endpoint to quiet))
        assertEquals(setOf(address("e2").endpoint), store.endpoints(profile))
    }

    @Test
    fun `a failed sign-out keeps the choice`() {
        keepRows()
        active()
        push.setCategories(quiet)
        push.await { it == PushState.Active(quiet) }
        runBlocking { push.leave() }
        assertTrue(rows.isEmpty())
        push.stay()
        awaitRows(mapOf(address("e1").endpoint to quiet))
        push.end()
        assertEquals(null, store.categories(profile))
    }

    @Test
    fun `reading the categories again leaves a choice being saved alone`() {
        active()
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.on("GET /api/push/prefs") {
            asked.countDown()
            answer.await(5, TimeUnit.SECONDS)
            mockwebserver3.MockResponse(code = 200, body = """{"categories":{"agent":true,"reviews":true,"ci":true}}""")
        }
        val states = CopyOnWriteArrayList<PushState>()
        push.refresh()
        assertTrue(asked.await(5, TimeUnit.SECONDS))
        val quiet = ALL.copy(ci = false)
        push.setCategories(quiet)
        scope.launch(Dispatchers.Unconfined) { push.state.collect { states += it } }
        answer.countDown()
        push.await { it == PushState.Active(quiet) }
        assertTrue(states.all { it is PushState.Active && it.categories == quiet }, "$states")
    }

    @Test
    fun `a new address from Google replaces the old one`() {
        active()
        server.requests()
        push.arrived(address("e1"))
        push.arrived(address("e2"))
        assertTrue("e1" in server.awaitRequest("POST /api/push/unsubscribe"))
        runBlocking { withTimeout(5_000) { while (store.endpoints(profile) != setOf(address("e2").endpoint)) kotlinx.coroutines.delay(10) } }
    }

    @Test
    fun `categories are saved, or taken back with the reason`() {
        active()
        val quiet = ALL.copy(ci = false)
        push.setCategories(quiet)
        assertEquals(PushState.Active(quiet), push.await { it is PushState.Active && !it.saving })
        server.on("POST /api/push/prefs", 500)
        push.setCategories(ALL)
        assertEquals(PushState.Active(quiet, problem = ServerProblem.ServerFailure(500)), push.await { it is PushState.Active && !it.saving })
    }

    @Test
    fun `a phone the server dropped registers again before the choice is saved`() {
        keepRows()
        active()
        rows.clear()
        val choice = ALL.copy(agent = false)
        push.setCategories(choice)
        assertEquals(PushState.Active(choice), push.await { it is PushState.Active && !it.saving })
        assertEquals(mapOf(address("e1").endpoint to choice), rows.toMap())
    }

    @Test
    fun `an expired sign-in is passed on`() {
        server.on("GET /api/push/vapid", 401, refusal("unauthorized"))
        push.refresh()
        runBlocking { withTimeout(5_000) { while (!expired) kotlinx.coroutines.delay(10) } }
    }

    @Test
    fun `the open session is not reported, and opening one clears it`() {
        push.show(PushNote("a", sessionId = "s1", tag = "s1"))
        push.show(PushNote("b", sessionId = "s2", tag = "s2"))
        push.opened("s1")
        push.show(PushNote("c", sessionId = "s1", tag = "ci:s1"))
        push.show(PushNote("test"))
        assertEquals(listOf("b", "test"), phone.shown.map { it.title })
        // The next session's screen opens before this one closes.
        push.opened("s2")
        push.closed("s1")
        push.show(PushNote("d", sessionId = "s2", tag = "s2"))
        push.show(PushNote("e", sessionId = "s1", tag = "s1"))
        assertEquals(listOf("test", "e"), phone.shown.map { it.title })
    }

    @Test
    fun `leaving tells the server, and nothing is shown any more`() {
        active()
        push.show(PushNote("a", sessionId = "s1", tag = "s1"))
        server.requests()
        runBlocking { push.leave() }
        push.end()
        push.show(PushNote("b", sessionId = "s1", tag = "s1"))
        push.refresh()
        push.arrived(address("e9"))
        Thread.sleep(100)
        assertEquals(listOf("""unsubscribe {"endpoint":"https://fcm.example/e1"}"""), posts())
        assertTrue(phone.shown.isEmpty())
        assertEquals("unregister", phone.calls.last())
        assertTrue(store.endpoints(profile).isEmpty())
    }

    private companion object {
        val ALL = PushCategories(agent = true, reviews = true, ci = true)
        const val OK = """{"ok":true}"""
    }

    private val desk = PushDesk(phone, store)
    private val identity = MutableStateFlow<Identity?>(null)
    private val relaying by lazy {
        PushRegistration(profile, shepherdApi(server.url, OkHttpClient()), phone, store, scope, 5.seconds, desk, identity) { expired = true }
            .also { registration -> phone.onRegister = { _, _ -> registration.arrived(address("e1")) } }
    }
    private val other = UUID.randomUUID()

    private fun relaying() {
        relaying.follow(visible, reachable)
        visible.value = true
        relaying.await { it is PushState.Active }
    }

    private fun nextSubscribe() = server.awaitRequest("POST /api/push/subscribe").substringAfter("\"locale\":\"en\"")

    @Test
    fun `a server that passes on is told who sends itself, and again when that changes`() {
        desk.sends(other, "other")
        identity.value = Identity("me", relaysPush = true)
        relaying()
        assertEquals(""","coveredInstances":["other"],"relayRemote":true}""", nextSubscribe())
        desk.sends(other, null)
        assertEquals(""","coveredInstances":[],"relayRemote":true}""", nextSubscribe())
        relaying.setRelays(false)
        assertEquals(""","coveredInstances":[],"relayRemote":false}""", nextSubscribe())
        assertFalse(store.relays(profile))
        relaying.await { it is PushState.Active }
    }

    @Test
    fun `an older server gets no fields it doesn't know`() {
        desk.sends(other, "other")
        for (known in listOf(null, Identity("me", relaysPush = null), Identity("me", relaysPush = false))) identity.value = known
        relaying()
        assertEquals("}", nextSubscribe())
    }

    @Test
    fun `only a server that registered this phone counts as sending`() {
        identity.value = Identity("me", relaysPush = false)
        server.on("POST /api/push/subscribe", 502)
        relaying.follow(visible, reachable)
        visible.value = true
        relaying.await { it is PushState.Failed }
        assertEquals(emptyMap(), store.direct())
        server.acceptPush()
        relaying.refresh()
        relaying.await { it is PushState.Active }
        assertEquals(mapOf(profile to "me"), store.direct())
        // It still has the phone, whatever a later attempt says.
        server.on("GET /api/push/prefs", 502)
        relaying.refresh()
        relaying.await { it is PushState.Failed }
        assertEquals(mapOf(profile to "me"), store.direct())
        server.on("GET /api/push/vapid", 200, """{"publicKey":null}""")
        relaying.refresh()
        relaying.await { it == PushState.ServerWithoutPush }
        assertEquals(emptyMap(), store.direct())
    }

    @Test
    fun `who the server is may turn out after it registered, and is forgotten with it`() {
        relaying()
        assertEquals(emptyMap(), store.direct())
        identity.value = Identity("me", relaysPush = false)
        runBlocking { withTimeout(5_000) { desk.direct.first { it == mapOf(profile to "me") } } }
        relaying.end()
        assertEquals(emptyMap(), desk.direct.value)
    }

    /** As after a restart or a disconnect: a new registration that only knows what was saved. */
    private fun parked() =
        PushRegistration(profile, shepherdApi(server.url, OkHttpClient()), phone, store, scope, 5.seconds, desk, identity) { expired = true }
            .also { registration -> phone.onRegister = { _, _ -> registration.arrived(address("e1")) } }

    @Test
    fun `a disconnected server is told when another one no longer sends, also if it takes two attempts`() {
        desk.sends(other, "other")
        identity.value = Identity("me", relaysPush = true)
        relaying()
        nextSubscribe()
        visible.value = false
        val parked = parked()
        val seen = MutableStateFlow(true)
        parked.followParked(seen)
        Thread.sleep(200)
        // What it was told still holds.
        assertTrue(server.requests().none { it.first == "POST /api/push/subscribe" })
        // Counted in the answer: a request can be seen here before it is answered.
        val attempts = AtomicInteger()
        server.on("POST /api/push/subscribe") {
            if (attempts.incrementAndGet() == 1) MockResponse(code = 502) else MockResponse(code = 200, body = OK)
        }
        desk.sends(other, null)
        nextSubscribe()
        assertEquals(""","coveredInstances":[],"relayRemote":true}""", nextSubscribe())
        runBlocking { withTimeout(5_000) { while (store.told(profile) != PushRelay(true, emptyList())) kotlinx.coroutines.delay(10) } }
    }

    @Test
    fun `a disconnected server that never had this phone isn't registered`() {
        identity.value = Identity("me", relaysPush = true)
        parked().followParked(MutableStateFlow(true))
        desk.sends(other, "other")
        Thread.sleep(200)
        assertTrue(server.requests().isEmpty())
    }
}
