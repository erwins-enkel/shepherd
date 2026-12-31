package run.shepherd.android.server

import java.net.URLEncoder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/** The cases of `PairingLinkTests.swift` and a few more. */
class PairingLinkTest {
    private val code = "shpp_" + "a".repeat(43)

    private fun encoded(text: String) = URLEncoder.encode(text, "UTF-8").replace("+", "%20")

    private fun link(server: String) = "shepherd://pair?server=${encoded(server)}&code=$code"

    private fun refused(raw: String) = assertNull(PairingLink.parse(raw), raw)

    @Test
    fun `a valid address is normalized like a typed one`() {
        val parsed = assertNotNull(PairingLink.parse(link(" HTTPS://Server.TS.NET:443/path?x=1#fragment ")))
        assertEquals("https://server.ts.net/", parsed.baseUrl.toString())
        assertEquals(code, parsed.code)
    }

    @Test
    fun `an insecure address is refused, a Tailscale name is not`() {
        refused(link("http://example.com"))
        assertNotNull(PairingLink.parse(link("http://server.tail.ts.net:7330")))
        refused(link("ftp://server.ts.net"))
    }

    @Test
    fun `a missing or malformed code is refused`() {
        val valid = link("https://server.ts.net")
        refused("shepherd://pair?server=https%3A%2F%2Fserver.ts.net")
        for (bad in listOf("shp_token", "", code.dropLast(1), code + "a", code.dropLast(1) + "%21", code.uppercase())) {
            refused(valid.replace(code, bad))
        }
    }

    @Test
    fun `foreign and ambiguous links are refused`() {
        val valid = link("https://server.ts.net")
        refused("https://example.com/?code=$code")
        refused("$valid&code=$code")
        refused("$valid&server=https%3A%2F%2Fother.ts.net")
        refused("$valid&extra=1")
        refused(valid.replace("shepherd://pair", "shepherd://other"))
        refused("$valid#fragment")
    }

    @Test
    fun `nothing may stand between host and query`() {
        val valid = link("https://server.ts.net")
        for (host in listOf("pair/", "pair/x", "pair:1", "me@pair", "me:x@pair")) refused(valid.replace("//pair", "//$host"))
        for (raw in listOf("", "pair", "shepherd://pair", "shepherd://pair?", " $valid", "$valid\n", valid.replace("https", "+https"))) {
            refused(raw)
        }
    }

    @Test
    fun `scheme and host ignore case`() {
        assertNotNull(PairingLink.parse(link("https://server.ts.net").replace("shepherd://pair", "SHEPHERD://Pair")))
    }

    @Test
    fun `the code is never printed`() =
        assertFalse(code in PairingLink.parse(link("https://server.ts.net")).toString())
}
