package run.shepherd.android.server

import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TestTimeSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient

/** The cases of `EventStreamTests.swift`. */
class EventStreamTest {
    private val server = FakeShepherd()
    private val scope = CoroutineScope(Dispatchers.Default)
    private val events = LinkedBlockingQueue<StreamEvent>()
    private val pauses = LinkedBlockingQueue<Duration>()
    private val time = TestTimeSource()
    private var hold = false
    private val stream =
        EventStream(server.url, OkHttpClient().signedIn(StoredCredential(TOKEN, "tok_1")), time) {
            pauses.add(it)
            if (hold) awaitCancellation()
        }

    @AfterTest
    fun stop() {
        scope.cancel()
        server.close()
    }

    private fun start(): Job = scope.launch { stream.run { events.add(it) } }

    private fun <T : Any> LinkedBlockingQueue<T>.next(): T = assertNotNull(poll(5, TimeUnit.SECONDS), "nothing came")

    private fun connected(): ServerSocket {
        assertEquals(StreamEvent.Connected, events.next())
        return server.sockets.next()
    }

    private fun presence(active: Boolean) = """{"type":"presence","active":$active}"""

    @Test
    fun `the address keeps a path prefix and drops query and fragment`() {
        fun url(base: String) = EventStream.eventsUrl(base.toHttpUrl()).toString()
        assertEquals("https://host/events", url("https://host/"))
        assertEquals("https://host:8443/shepherd/events", url("https://host:8443/shepherd/?a=b#c"))
        assertEquals("http://localhost:7330/shepherd/events", url("http://localhost:7330/shepherd"))
    }

    @Test
    fun `the token rides on the handshake`() {
        server.acceptEvents()
        start()
        connected()
        assertEquals("Bearer $TOKEN", server.requests().single().second.headers["Authorization"])
    }

    @Test
    fun `frames keep their raw name, large ones too, and broken ones are dropped`() {
        server.acceptEvents()
        start()
        val socket = connected()
        for (broken in listOf("not json", "[]", """{"data":{}}""", """{"event":7,"data":{}}""", """{"event":"x"}"""))
            socket.web.send(broken)
        socket.send("from:the-future", """{"id":"s1"}""")
        val frame = assertIs<StreamEvent.Frame>(events.next())
        assertEquals("from:the-future", frame.name)
        assertEquals(JsonPrimitive("s1"), frame.data.jsonObject["id"])
        socket.send("big", "\"${"x".repeat(3 * 1024 * 1024)}\"")
        assertEquals("big", assertIs<StreamEvent.Frame>(events.next()).name)
    }

    @Test
    fun `presence starts false and follows every change and connection`() {
        server.acceptEvents()
        start()
        val first = connected()
        assertEquals(presence(false), first.received.next())
        stream.setActive(true)
        stream.setActive(true)
        assertEquals(presence(true), first.received.next())
        first.web.close(1001, null)
        assertEquals(StreamEvent.Lost(null), events.next())
        assertEquals(presence(true), connected().received.next())
        assertNull(first.received.poll(), "an unchanged value is not sent again")
    }

    @Test
    fun `failed attempts wait longer each time, up to half a minute`() {
        server.on("GET /events", 503)
        hold = false
        start()
        val seconds = List(7) { pauses.next().inWholeSeconds }
        assertEquals(listOf<Long>(1, 2, 4, 8, 16, 30, 30), seconds)
        assertEquals(StreamEvent.Lost(ServerProblem.ServerFailure(503)), events.next())
    }

    @Test
    fun `a useful connection starts the waits over, one that drops at once doesn't`() {
        server.acceptEvents()
        start()
        fun drop(socket: ServerSocket): Duration {
            socket.web.close(1001, null)
            assertEquals(StreamEvent.Lost(null), events.next())
            return pauses.next()
        }
        assertEquals(1.seconds, drop(connected()))
        assertEquals(2.seconds, drop(connected()))
        val heard = connected()
        heard.send("x", "{}")
        assertIs<StreamEvent.Frame>(events.next())
        assertEquals(1.seconds, drop(heard))
        assertEquals(1.seconds, drop(connected()))
        val lasting = connected()
        time += 5.seconds
        assertEquals(1.seconds, drop(lasting))
    }

    @Test
    fun `reconnecting now cuts the wait short`() {
        hold = true
        server.on("GET /events", 503)
        start()
        pauses.next()
        assertIs<StreamEvent.Lost>(events.next())
        server.acceptEvents()
        stream.reconnectNow()
        connected()
    }

    @Test
    fun `reconnecting now replaces a live socket in order`() {
        server.acceptEvents()
        start()
        connected()
        stream.reconnectNow()
        assertEquals(StreamEvent.Lost(null), events.next())
        connected()
        assertNull(pauses.poll(), "without a wait")
    }

    @Test
    fun `a connection called useless is retried after a growing wait`() {
        server.acceptEvents()
        start()
        for (expected in listOf(1.seconds, 2.seconds)) {
            val socket = connected()
            socket.send("x", "{}")
            assertIs<StreamEvent.Frame>(events.next())
            stream.fail()
            assertEquals(StreamEvent.Lost(null), events.next())
            assertEquals(expected, pauses.next())
        }
    }

    @Test
    fun `stopping closes the socket and stays quiet`() {
        server.acceptEvents()
        val run = start()
        connected()
        run.cancel()
        assertNull(events.poll(300, TimeUnit.MILLISECONDS))
        assertEquals(1, server.requests().size)
    }

    @Test
    fun `only a Shepherd's own refusal ends the stream`() {
        hold = true
        server.on("GET /events", 401, "<html>hotel wifi</html>")
        start()
        assertEquals(StreamEvent.Lost(ServerProblem.NotShepherd), events.next())
        server.on("GET /events", 401, refusal("unauthorized"))
        stream.reconnectNow()
        assertEquals(StreamEvent.Refused, events.next())
    }

    @Test
    fun `nobody there is unreachable`() {
        hold = true
        server.close()
        start()
        assertEquals(StreamEvent.Lost(ServerProblem.Unreachable), events.next())
    }
}
