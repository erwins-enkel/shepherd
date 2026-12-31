package run.shepherd.android.ui

import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.ServerState

@OptIn(ExperimentalCoroutinesApi::class)
class ConnectViewModelTest {
    private val server = MockWebServer()
    private val model = ConnectViewModel()

    @BeforeTest
    fun start() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        server.start()
    }

    @AfterTest
    fun stop() {
        server.close()
        Dispatchers.resetMain()
    }

    private fun connectAndWait(): ServerState? = runBlocking {
        model.connect()
        withTimeout(5_000) { model.state.first { it.server != ServerState.Checking } }.server
    }

    private fun connectSuccessfully() {
        server.enqueue(MockResponse(body = """{"ok":true,"version":"2.13.0"}"""))
        model.editAddress(server.url("/").toString())
        assertEquals(ServerState.Reachable("2.13.0"), connectAndWait())
    }

    @Test
    fun `a wrong address is refused without a request`() {
        model.editAddress("http://example.com")
        model.connect()

        assertEquals(ConnectUiState("http://example.com", AddressError.Insecure), model.state.value)
        assertEquals(0, server.requestCount)
    }

    @Test
    fun `a new check drops the previous result at once`() {
        connectSuccessfully()

        // Nothing is enqueued, so the second check stays open.
        model.connect()

        assertEquals(ServerState.Checking, model.state.value.server)
    }

    @Test
    fun `editing the address drops the result of the old one`() {
        connectSuccessfully()

        model.editAddress("https://other.example.com")

        assertNull(model.state.value.server)
    }

    @Test
    fun `a check that was abandoned cannot report later`() = runBlocking {
        model.editAddress(server.url("/").toString())
        model.connect()
        model.editAddress("https://other.example.com")

        server.enqueue(MockResponse(body = """{"ok":true,"version":"2.13.0"}"""))
        kotlinx.coroutines.delay(200)

        assertNull(model.state.value.server)
    }
}
