package run.shepherd.android.server

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** The cases of `ServerProfileTests.swift` and `AppModelCoreTests.swift`. */
class ServerAddressTest {
    private fun parsed(raw: String) = ServerAddress.parse(raw).toString()

    private fun error(raw: String) = assertFailsWith<AddressException>(raw) { ServerAddress.parse(raw) }.error

    @Test
    fun `https is accepted for any host`() =
        assertEquals("https://shepherd.example.com/", parsed("https://shepherd.example.com"))

    @Test
    fun `a bare host gets https and keeps its port`() {
        assertEquals("https://box.example.ts.net/", parsed("  box.example.ts.net\n"))
        assertEquals("https://box:7330/", parsed("box:7330"))
    }

    @Test
    fun `path, query, credentials and case are stripped`() {
        assertEquals("https://box.example.ts.net/", parsed("HTTPS://BOX.Example.TS.NET/api/health?x=1#y"))
        assertEquals("https://box.example.ts.net/", parsed("https://me:secret@box.example.ts.net"))
    }

    @Test
    fun `plain http is rejected for a public host`() =
        assertEquals(AddressError.Insecure, error("http://shepherd.example.com:7330"))

    @Test
    fun `plain http is accepted for this device`() {
        for (host in listOf("localhost", "127.0.0.1", "[::1]", "[0:0:0:0:0:0:0:1]")) parsed("http://$host:7330")
        for (host in listOf("127.0.0.2", "127.example.com")) assertEquals(AddressError.Insecure, error("http://$host"), host)
    }

    @Test
    fun `plain http is accepted for Tailscale names, on a label boundary`() {
        parsed("http://mac-mini.tail1234.ts.net:7330")
        parsed("http://mini.tail1234.ts.net.:7330")
        for (host in listOf("evilts.net", "ts.net", "a.ts.net.evil.com")) {
            assertEquals(AddressError.Insecure, error("http://$host"), host)
        }
    }

    @Test
    fun `an empty address is its own error`() = assertEquals(AddressError.Empty, error("   \n "))

    @Test
    fun `other schemes and missing hosts are malformed`() {
        for (raw in listOf("ws://box.example.ts.net", "ftp://localhost:7330", "https://", "http:///api", "//localhost", "a b")) {
            assertEquals(AddressError.Malformed, error(raw), raw)
        }
    }
}
