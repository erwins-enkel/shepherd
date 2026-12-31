package run.shepherd.android.server

import java.util.concurrent.ConcurrentHashMap
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest

const val TOKEN = "shp_minted"
const val CODE = "shpp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

val MINTED =
    """{"token":"$TOKEN","entry":{"id":"tok_1","name":"x","hint":"…","createdAt":1,"lastUsedAt":null,"expiresAt":null,"scope":"full","repoPaths":null}}"""

fun refusal(error: String) = """{"error":"$error"}"""

/** A server with one scripted answer per route. It starts out as a Shepherd that agrees to everything. */
class FakeShepherd {
    val web = MockWebServer()
    val url by lazy { web.url("/") }
    private val answers = ConcurrentHashMap<String, () -> MockResponse>()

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
                    answers["${request.method} ${request.url.encodedPath}"]?.invoke() ?: MockResponse(code = 404)
            }
        web.start()
    }

    fun on(route: String, answer: () -> MockResponse) {
        answers[route] = answer
    }

    fun on(route: String, code: Int, body: String = "") = on(route) { MockResponse(code = code, body = body) }

    fun link(code: String = CODE) =
        "shepherd://pair?server=http%3A%2F%2F${url.host}%3A${url.port}&code=$code"

    /** Every request since the last call, as "METHOD /path" with the request itself. */
    fun requests(): List<Pair<String, RecordedRequest>> =
        generateSequence { web.takeRequest(0, java.util.concurrent.TimeUnit.MILLISECONDS) }
            .map { "${it.method} ${it.url.encodedPath}" to it }
            .toList()

    fun close() = web.close()
}
