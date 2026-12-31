package run.shepherd.android.server

import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

const val TOKEN = "shp_minted"
const val CODE = "shpp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

val MINTED =
    """{"token":"$TOKEN","entry":{"id":"tok_1","name":"x","hint":"…","createdAt":1,"lastUsedAt":null,"expiresAt":null,"scope":"full","repoPaths":null}}"""

fun refusal(error: String) = """{"error":"$error"}"""

/** The server's end of one `/events` connection. */
class ServerSocket : WebSocketListener() {
    private val opened = LinkedBlockingQueue<WebSocket>()
    val received = LinkedBlockingQueue<String>()
    val web: WebSocket by lazy { opened.poll(5, java.util.concurrent.TimeUnit.SECONDS) ?: error("never opened") }

    override fun onOpen(webSocket: WebSocket, response: Response) {
        opened.add(webSocket)
    }

    override fun onMessage(webSocket: WebSocket, text: String) {
        received.add(text)
    }

    override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
        webSocket.close(code, null)
    }

    fun send(event: String, data: String) = web.send("""{"event":"$event","data":$data}""")
}

/** A server with one scripted answer per route. It starts out as a Shepherd that agrees to everything. */
class FakeShepherd {
    val web = MockWebServer()
    val url by lazy { web.url("/") }
    private val answers = ConcurrentHashMap<String, (RecordedRequest) -> MockResponse>()

    init {
        val cookie = "shepherd_session=fake; Path=/; HttpOnly"
        on("POST /api/login") {
            MockResponse.Builder().body("""{"ok":true}""").addHeader("Set-Cookie", cookie).build()
        }
        on("POST /api/access-tokens", 201, MINTED)
        on("POST /api/pair", 201, MINTED)
        on("DELETE /api/access-tokens/tok_1", 200, """{"ok":true}""")
        on("GET /api/me", 200, """{"authenticated":true}""")
        on("GET /api/health", 200, """{"ok":true,"version":"2.13.0"}""")
        web.dispatcher =
            object : Dispatcher() {
                override fun dispatch(request: RecordedRequest) =
                    answers["${request.method} ${request.url.encodedPath}"]?.invoke(request) ?: MockResponse(code = 404)
            }
        web.start()
    }

    fun on(route: String, answer: () -> MockResponse) {
        answers[route] = { answer() }
    }

    fun onRequest(route: String, answer: (RecordedRequest) -> MockResponse) {
        answers[route] = answer
    }

    fun on(route: String, code: Int, body: String = "") = on(route) { MockResponse(code = code, body = body) }

    /** Answers `/events` with a socket; every connection goes to [sockets]. */
    val sockets = LinkedBlockingQueue<ServerSocket>()

    fun acceptEvents() =
        on("GET /events") { MockResponse.Builder().webSocketUpgrade(ServerSocket().also(sockets::add)).build() }

    /** Takes any push registration, with all categories on. */
    fun acceptPush() {
        on("GET /api/push/vapid", 200, """{"publicKey":"KEY"}""")
        on("GET /api/push/prefs", 200, """{"categories":{"agent":true,"reviews":true,"ci":true}}""")
        for (route in listOf("subscribe", "unsubscribe", "prefs")) on("POST /api/push/$route", 200, """{"ok":true}""")
    }

    /** The body of the next request to [route]; what comes before it is skipped. */
    fun awaitRequest(route: String): String {
        while (true) {
            val request = web.takeRequest(5, java.util.concurrent.TimeUnit.SECONDS) ?: error("no $route")
            if ("${request.method} ${request.url.encodedPath}" == route) return request.body?.utf8().orEmpty()
        }
    }

    fun link(code: String = CODE) =
        "shepherd://pair?server=http%3A%2F%2F${url.host}%3A${url.port}&code=$code"

    /** Every request since the last call, as "METHOD /path" with the request itself. */
    fun requests(): List<Pair<String, RecordedRequest>> =
        generateSequence { web.takeRequest(0, java.util.concurrent.TimeUnit.MILLISECONDS) }
            .map { "${it.method} ${it.url.encodedPath}" to it }
            .toList()

    fun close() = web.close()
}
