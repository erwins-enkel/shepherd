package run.shepherd.android.ui

import java.io.File
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.task.MemoryDrafts
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.R
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.EncryptedCredentialStore
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.ProfileStore
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignIn
import run.shepherd.android.server.SignInProblem
import run.shepherd.android.server.refusal
import run.shepherd.android.server.testKey

@OptIn(ExperimentalCoroutinesApi::class)
class ConnectViewModelTest {
    @get:Rule val folder = TemporaryFolder()

    private val server = FakeShepherd()
    private val scope = CoroutineScope(Dispatchers.Default)
    private val servers by lazy {
        val http = OkHttpClient()
        val profiles = ProfileStore(File(folder.root, "profiles.json"))
        Servers(
            profiles,
            EncryptedCredentialStore(folder.root) { testKey() },
            MemoryChats(),
            MemoryDrafts(),
            FakePhone(),
            MemoryPush(), fakeVoice(),
            SignIn(http, "Pixel 9"),
            http,
            scope,
            Dispatchers.IO,
        )
    }
    private val model by lazy { ConnectViewModel(servers) }

    @BeforeTest fun start() = Dispatchers.setMain(UnconfinedTestDispatcher())

    @AfterTest
    fun stop() {
        scope.cancel()
        server.close()
        Dispatchers.resetMain()
    }

    private fun await(condition: (ConnectUiState) -> Boolean) = runBlocking {
        withTimeout(5_000) { model.state.first(condition) }
    }

    private fun signIn(): ConnectUiState {
        model.editAddress(server.url.toString())
        model.editPassword("hunter2")
        model.signIn()
        return await { !it.busy }
    }

    private fun open(link: String): ConnectUiState {
        model.openLink(link)
        return await { !it.busy }
    }

    @Test
    fun `a wrong address is refused without a request`() {
        model.editAddress("http://example.com")
        model.editPassword("hunter2")
        model.signIn()
        assertEquals(AddressError.Insecure, model.state.value.addressError)
        assertEquals(0, server.web.requestCount)
        model.editAddress("https://example.com")
        assertEquals(null, model.state.value.addressError)
    }

    @Test
    fun `every failure has its own text and clears the password`() {
        val texts = mutableListOf<Int>()
        fun shown(state: ConnectUiState) {
            assertEquals("", state.password)
            texts += message(state.problem!!).text
        }
        server.on("POST /api/login", 401, refusal("invalid password"))
        shown(signIn())
        server.on("POST /api/login", 429, refusal("login_rate_limited"))
        shown(signIn())
        shown(open("https://example.com"))
        for ((code, error) in
            listOf(401 to "pairing_code_expired", 401 to "pairing_code_used", 401 to "pairing_code_invalid", 429 to "x")) {
            server.on("POST /api/pair", code, refusal(error))
            shown(open(server.link()))
        }
        assertEquals(
            listOf(
                R.string.login_error,
                R.string.native_login_rate_limited,
                R.string.native_pairing_invalid,
                R.string.android_pairing_expired,
                R.string.android_pairing_used,
                R.string.native_pairing_expired,
                R.string.native_pairing_rate_limited,
            ),
            texts,
        )
        assertEquals(texts.size, texts.toSet().size)
    }

    @Test
    fun `a success leaves nothing in the form, an expired sign-in brings the address back`() {
        assertEquals(ConnectUiState(connected = true), signIn())
        server.on("GET /api/me", 401, refusal("unauthorized"))
        servers.state.value.connections.single().check()
        assertEquals(server.url.toString().removeSuffix("/"), await { it.address.isNotEmpty() }.address)
    }

    @Test
    fun `a scanned code closes the scanner`() {
        model.openScanner()
        assertTrue(model.state.value.scanning)
        val state = open("nonsense")
        assertFalse(state.scanning)
        assertEquals(SignInProblem.NotAPairingCode, state.problem)
    }

    @Test
    fun `the password is never printed`() {
        model.editPassword("hunter2")
        assertFalse("hunter2" in model.state.value.toString())
    }
}
