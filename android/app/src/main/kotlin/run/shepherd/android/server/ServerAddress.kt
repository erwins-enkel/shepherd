package run.shepherd.android.server

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** Why an entered address is not usable. */
enum class AddressError {
    Empty,
    Malformed,

    /** Plain http to a host that is neither this device nor a Tailscale name. */
    Insecure,
}

class AddressException(val error: AddressError) : Exception(error.name)

/**
 * The address rules of the iPhone app: `RemoteServerForm.normalize` and
 * `ServerProfile.requireSecureRemote`.
 */
object ServerAddress {
    /**
     * Scheme, host and port of what the operator typed. A bare host gets `https://`; path, query,
     * fragment and any credentials are dropped.
     *
     * @throws AddressException when it is empty, not an address, or not allowed over plain http
     */
    fun parse(raw: String): HttpUrl {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) throw AddressException(AddressError.Empty)
        val withScheme = if ("://" in trimmed) trimmed else "https://$trimmed"
        // OkHttp skips surplus slashes and would read "http:///api" as the host "api".
        val authority = withScheme.substringAfter("://")
        val typed = withScheme.toHttpUrlOrNull()
        if (typed == null || authority.startsWith("/") || authority.startsWith("\\")) {
            throw AddressException(AddressError.Malformed)
        }
        val url = HttpUrl.Builder().scheme(typed.scheme).host(typed.host).port(typed.port).build()
        if (!url.isHttps && !isLoopback(url.host) && !isTailnet(url.host)) {
            throw AddressException(AddressError.Insecure)
        }
        return url
    }

    /** With the leading dot, so "evilts.net" and a bare "ts.net" are no Tailscale names. */
    private fun isTailnet(host: String) = host.removeSuffix(".").endsWith(".ts.net")

    private fun isLoopback(host: String): Boolean {
        if (host == "localhost" || host == "::1") return true
        val octets = host.split(".")
        return octets.size == 4 && octets[0] == "127" && octets.all { it.toUByteOrNull() != null }
    }
}
