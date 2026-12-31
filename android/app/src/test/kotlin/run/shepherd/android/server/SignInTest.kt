package run.shepherd.android.server

import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import run.shepherd.android.client.ShepherdJson

/** The cases of `ProfileSetupTests.swift` that apply here, and what is new on Android. */
class SignInTest {
    private val server = FakeShepherd()
    private val signIn = SignIn(OkHttpClient(), "Pixel 9")
    private var stored: StoredCredential? = null

    @AfterTest fun stop() = server.close()

    private fun attempt(block: suspend () -> Unit): SignInProblem? = runBlocking {
        try {
            block()
            null
        } catch (e: SignInException) {
            e.problem
        }
    }

    private fun login() = attempt { signIn.login(server.url, "hunter2") { stored = it } }

    private fun pair() = attempt { signIn.pair(assertNotNull(PairingLink.parse(server.link()))) { stored = it } }

    private fun revoke() = runBlocking { signIn.revoke(server.url, StoredCredential(TOKEN, "tok_1")) }

    private fun json(request: RecordedRequest) =
        ShepherdJson.decodeFromString<JsonObject>(request.body!!.utf8())

    private val notShepherd = SignInProblem.Server(ServerProblem.NotShepherd)

    @Test
    fun `login mints a full token that never expires, with the cookie and no bearer`() {
        assertNull(login())
        assertEquals(StoredCredential(TOKEN, "tok_1"), stored)
        val (login, mint) = server.requests()
        assertEquals("""{"password":"hunter2"}""", login.second.body!!.utf8())
        assertEquals("POST /api/access-tokens", mint.first)
        assertEquals("""{"name":"Shepherd for Android (Pixel 9)","scope":"full"}""", mint.second.body!!.utf8())
        assertEquals("shepherd_session=fake", mint.second.headers["Cookie"])
        assertNull(mint.second.headers["Authorization"])
    }

    @Test
    fun `the cookie is gone after signing in`() {
        login()
        server.requests()
        revoke()
        pair()
        assertTrue(server.requests().all { it.second.headers["Cookie"] == null })
    }

    @Test
    fun `each refused login has its own reason, stores nothing and mints nothing`() {
        val cases =
            listOf(
                Triple(401, refusal("invalid password"), SignInProblem.WrongPassword),
                Triple(429, refusal("login_rate_limited"), SignInProblem.LoginRateLimited),
                Triple(400, refusal("invalid json"), SignInProblem.Mismatch),
                Triple(404, "", notShepherd),
                Triple(200, "<html>router</html>", notShepherd),
                Triple(502, "", SignInProblem.Server(ServerProblem.ServerFailure(502))),
            )
        for ((code, body, problem) in cases) {
            server.on("POST /api/login", code, body)
            assertEquals(problem, login(), "$code $body")
            assertEquals(1, server.requests().size)
        }
        assertNull(stored)
    }

    @Test
    fun `a refused token is an error`() {
        server.on("POST /api/access-tokens", 403, refusal("operator_session_required"))
        assertEquals(SignInProblem.Forbidden, login())
        server.on("POST /api/access-tokens", 201, MINTED.replace(TOKEN, "shp_line\\nbreak"))
        assertEquals(notShepherd, login())
        assertNull(stored)
    }

    @Test
    fun `pairing sends code, device and platform, without cookie or bearer`() {
        assertNull(pair())
        assertEquals(StoredCredential(TOKEN, "tok_1"), stored)
        val (route, request) = server.requests().single()
        assertEquals("POST /api/pair", route)
        assertEquals(
            ShepherdJson.decodeFromString<JsonObject>("""{"code":"$CODE","deviceName":"Pixel 9","platform":"android"}"""),
            json(request),
        )
        assertNull(request.headers["Authorization"])
    }

    @Test
    fun `each refused pairing has its own reason and stores nothing`() {
        val cases =
            listOf(
                Triple(401, refusal("pairing_code_expired"), SignInProblem.PairingExpired),
                Triple(401, refusal("pairing_code_used"), SignInProblem.PairingUsed),
                Triple(401, refusal("pairing_code_invalid"), SignInProblem.PairingRefused),
                Triple(401, refusal("something new"), SignInProblem.PairingRefused),
                Triple(401, "<html>", SignInProblem.PairingRefused),
                Triple(429, refusal("pairing_rate_limited"), SignInProblem.PairingRateLimited),
                Triple(400, refusal("invalid body"), SignInProblem.Mismatch),
                Triple(404, "", notShepherd),
            )
        for ((code, body, problem) in cases) {
            server.on("POST /api/pair", code, body)
            assertEquals(problem, pair(), "$code $body")
        }
        assertNull(stored)
    }

    @Test
    fun `a token that can't be stored is revoked`() {
        val failing: suspend (StoredCredential) -> Unit = { throw StorageException("full") }
        assertEquals(SignInProblem.NotStored, attempt { signIn.login(server.url, "hunter2", failing) })
        // With the cookie: an older server lets no token revoke itself.
        val (route, request) = server.requests().last()
        assertEquals("DELETE /api/access-tokens/tok_1", route)
        assertEquals("shepherd_session=fake", request.headers["Cookie"])

        assertEquals(
            SignInProblem.NotStored,
            attempt { signIn.pair(assertNotNull(PairingLink.parse(server.link())), failing) },
        )
        assertEquals("Bearer $TOKEN", server.requests().last().second.headers["Authorization"])
    }

    @Test
    fun `password, code and token don't follow a redirect`() {
        val elsewhere = FakeShepherd()
        fun redirect(path: String) = MockResponse.Builder().code(307).addHeader("Location", "${elsewhere.url}$path").build()
        server.on("POST /api/login") { redirect("api/login") }
        server.on("POST /api/pair") { redirect("api/pair") }
        server.on("DELETE /api/access-tokens/tok_1") { redirect("api/access-tokens/tok_1") }
        assertEquals(listOf(notShepherd, notShepherd, notShepherd), listOf(login(), pair(), revoke()))
        assertEquals(0, elsewhere.web.requestCount)
        elsewhere.close()
    }

    @Test
    fun `a revoked or unknown token counts as revoked`() {
        assertNull(revoke())
        assertEquals("Bearer $TOKEN", server.requests().single().second.headers["Authorization"])
        for (code in listOf(401, 404)) {
            server.on("DELETE /api/access-tokens/tok_1", code, refusal("unauthorized"))
            assertNull(revoke(), "$code")
        }
    }

    @Test
    fun `anything else is no revocation`() {
        val cases =
            listOf(
                Triple(403, refusal("operator_session_required"), SignInProblem.Forbidden),
                Triple(500, "", SignInProblem.Server(ServerProblem.ServerFailure(500))),
                Triple(200, "<html>router</html>", notShepherd),
                Triple(200, """{"ok":false}""", notShepherd),
                Triple(401, "<html>proxy</html>", notShepherd),
                Triple(404, "", notShepherd),
            )
        for ((code, body, problem) in cases) {
            server.on("DELETE /api/access-tokens/tok_1", code, body)
            assertEquals(problem, revoke(), "$code $body")
        }
        server.close()
        assertEquals(SignInProblem.Server(ServerProblem.Unreachable), revoke())
    }

    @Test
    fun `the token name fits the contract and cuts no emoji in half`() {
        assertEquals("Shepherd for Android (Pixel 9)", SignIn.tokenName("Pixel 9"))
        val long = SignIn.tokenName("x".repeat(200))
        assertEquals(64, long.length)
        assertTrue(long.endsWith("x)"))
        for (pad in 0..3) {
            val emoji = SignIn.tokenName("x".repeat(pad) + "📱".repeat(40))
            assertTrue(emoji.length <= 64)
            assertFalse(emoji.dropLast(1).last().isHighSurrogate())
        }
    }
}
