package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import run.shepherd.android.client.shepherdApi

class VoiceApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private var expired = 0
    private val api by lazy {
        VoiceApi(shepherdApi(server.url, http), shepherdApi(server.url, http.sendingOnce(TRANSCRIBE_LIMIT))) { expired++ }
    }

    @AfterTest fun stop() = server.close()

    private fun available() = runBlocking { api.available() }

    private fun transcribe() = runBlocking { api.transcribe(byteArrayOf(1, 2, 3), "de") }

    private fun plugins(vararg ids: String) =
        server.on("GET /api/plugins", 200, """{"plugins":[${ids.joinToString { """{"id":"$it"}""" }}]}""")

    private fun status(available: Boolean) =
        server.on(
            "GET /api/plugins/voice-whisper/status",
            200,
            """{"available":$available,"engine":null,"model":null,"ffmpeg":true,"language":"auto","preferLocal":false,"hint":""}""",
        )

    @Test
    fun `a server without the plugin is not asked for its status`() {
        plugins("other")
        assertEquals(false, available())
        assertEquals(listOf("GET /api/plugins"), server.requests().map { it.first })
    }

    @Test
    fun `the plugin says whether it can transcribe`() {
        plugins("voice-whisper")
        assertEquals(false, available(), "no status route")
        status(false)
        assertEquals(false, available())
        status(true)
        assertEquals(true, available())
    }

    @Test
    fun `no answer is not the same as no plugin`() {
        server.on("GET /api/plugins", 502)
        assertFailsWith<ServerProblemException> { available() }
        server.on("GET /api/plugins", 200, "<html>hotel wifi</html>")
        assertFailsWith<ServerProblemException> { available() }
        server.on("GET /api/plugins", 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { available() }
        assertEquals(1, expired)
    }

    @Test
    fun `a clip goes out as WAV with the bare language`() {
        server.on("POST /api/plugins/voice-whisper/transcribe", 200, """{"text":" Hallo. "}""")
        assertEquals("Hallo.", transcribe())
        val body = server.requests().single().second.body!!.utf8()
        assertTrue("""name="file"; filename="clip.wav"""" in body, body)
        assertTrue("Content-Type: audio/wav" in body, body)
        assertTrue(Regex("""name="lang"\r\n[^"]*\r\n\r\nde\r\n""").containsMatchIn(body), body)
        assertTrue("mode" !in body, body)
    }

    @Test
    fun `without a text there is none`() {
        for ((code, body) in listOf(200 to """{"text":" "}""", 200 to "nonsense", 404 to "", 429 to "busy", 500 to "")) {
            server.on("POST /api/plugins/voice-whisper/transcribe", code, body)
            assertNull(transcribe(), "$code")
        }
        assertEquals(0, expired)
        server.on("POST /api/plugins/voice-whisper/transcribe", 401, refusal("unauthorized"))
        assertNull(transcribe())
        assertEquals(1, expired)
        server.close()
        assertNull(transcribe())
    }
}
