package run.shepherd.android.server

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** A scanned or opened pairing invitation. The code is a short-lived secret, so it is never printed. */
class PairingLink private constructor(val baseUrl: HttpUrl, val code: String) {
    override fun toString() = "PairingLink($baseUrl)"

    companion object {
        // No path, port, user info or fragment. "+" is refused because HttpUrl would read it as a space.
        private val Shape = Regex("""shepherd://pair\?([^#\s+]+)""", RegexOption.IGNORE_CASE)
        private val Code = Regex("shpp_[A-Za-z0-9_-]{43}")

        /** The rules of `PairingLink.swift`. Null for anything but `shepherd://pair?server=…&code=…`. */
        fun parse(raw: String): PairingLink? {
            val query = Shape.matchEntire(raw)?.groupValues?.get(1) ?: return null
            val url = "https://pair/?$query".toHttpUrlOrNull() ?: return null
            if (url.querySize != 2) return null
            val server = url.queryParameterValues("server").singleOrNull() ?: return null
            val code = url.queryParameterValues("code").singleOrNull() ?: return null
            if (!Code.matches(code)) return null
            return try {
                PairingLink(ServerAddress.parse(server), code)
            } catch (_: AddressException) {
                null
            }
        }
    }
}
