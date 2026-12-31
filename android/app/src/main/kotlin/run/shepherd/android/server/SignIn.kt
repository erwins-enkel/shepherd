package run.shepherd.android.server

import java.text.BreakIterator
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.AccessTokenMintRequest
import run.shepherd.android.api.models.AccessTokenMinted
import run.shepherd.android.api.models.LoginRequest
import run.shepherd.android.api.models.PairRequest
import run.shepherd.android.api.models.TokenScope
import run.shepherd.android.client.shepherdApi

/** Why signing in or out didn't work. Each one has its own text. */
sealed interface SignInProblem {
    data object WrongPassword : SignInProblem

    data object LoginRateLimited : SignInProblem

    /** What was scanned or opened is no pairing link. */
    data object NotAPairingCode : SignInProblem

    data object PairingExpired : SignInProblem

    data object PairingUsed : SignInProblem

    /** Refused without saying why: an older server, or a code the server no longer knows. */
    data object PairingRefused : SignInProblem

    data object PairingRateLimited : SignInProblem

    data object Forbidden : SignInProblem

    /** A Shepherd that doesn't understand this app's request. */
    data object Mismatch : SignInProblem

    data object NotStored : SignInProblem

    /** A pairing link never replaces the server the app is signed in to. */
    data class AlreadyConnected(val server: String) : SignInProblem

    data class Server(val problem: ServerProblem) : SignInProblem
}

class SignInException(val problem: SignInProblem) : Exception(problem.toString())

/**
 * First contact with a server and the way out again, as in `ProfileSetup.swift`: exchanges the
 * password or a pairing code for an access token, and revokes it.
 *
 * `store` puts the new token away. If it throws a [StorageException], the token is revoked, because
 * nothing would ever use it.
 */
class SignIn(http: OkHttpClient, private val deviceName: String) {
    private val http = http.withoutRedirects().callTimeout(30, TimeUnit.SECONDS).build()

    /** The password is used once. The session cookie lives in this call's own client only. */
    suspend fun login(baseUrl: HttpUrl, password: String, store: suspend (StoredCredential) -> Unit) {
        val api = shepherdApi(baseUrl, http.newBuilder().cookieJar(OneLoginCookies()).build())
        val login = ask { api.login(LoginRequest(password)) }
        when (login.code()) {
            200 -> if (login.body()?.ok != true) fail(ServerProblem.NotShepherd)
            401 -> throw SignInException(SignInProblem.WrongPassword)
            429 -> throw SignInException(SignInProblem.LoginRateLimited)
            else -> unexpected(login)
        }
        withContext(NonCancellable) {
            val request = AccessTokenMintRequest(tokenName(deviceName), scope = TokenScope.full)
            val minted = ask { api.mintAccessToken(request) }
            when (minted.code()) {
                201 -> keep(minted, store) { api }
                403 -> throw SignInException(SignInProblem.Forbidden)
                else -> unexpected(minted)
            }
        }
    }

    suspend fun pair(link: PairingLink, store: suspend (StoredCredential) -> Unit) =
        withContext(NonCancellable) {
            val api = shepherdApi(link.baseUrl, http)
            val request = PairRequest(link.code, fitting(deviceName, NAME_MAX), PairRequest.Platform.android)
            val minted = ask { api.pairDevice(request) }
            when (minted.code()) {
                201 -> keep(minted, store) { shepherdApi(link.baseUrl, http.signedIn(it)) }
                401 ->
                    throw SignInException(
                        when (minted.shepherdError()) {
                            "pairing_code_expired" -> SignInProblem.PairingExpired
                            "pairing_code_used" -> SignInProblem.PairingUsed
                            else -> SignInProblem.PairingRefused
                        },
                    )
                429 -> throw SignInException(SignInProblem.PairingRateLimited)
                else -> unexpected(minted)
            }
        }

    /** Null when the token is dead on the server, otherwise why that isn't certain. */
    suspend fun revoke(baseUrl: HttpUrl, credential: StoredCredential): SignInProblem? =
        try {
            val answer = ask { shepherdApi(baseUrl, http.signedIn(credential)).revokeAccessToken(credential.tokenId) }
            when (answer.code()) {
                200 -> if (answer.body()?.ok == true) null else SignInProblem.Server(ServerProblem.NotShepherd)
                // Only from a Shepherd: the token is already unknown there.
                401, 404 -> if (answer.shepherdError() != null) null else SignInProblem.Server(ServerProblem.NotShepherd)
                403 -> SignInProblem.Forbidden
                else -> unexpected(answer)
            }
        } catch (e: SignInException) {
            e.problem
        }

    private suspend fun keep(
        minted: Response<AccessTokenMinted>,
        store: suspend (StoredCredential) -> Unit,
        api: (StoredCredential) -> DefaultApi,
    ) {
        val body = minted.body()
        // Anything else can't go into a header.
        if (body == null || !Token.matches(body.token)) fail(ServerProblem.NotShepherd)
        val credential = StoredCredential(body.token, body.entry.id)
        try {
            store(credential)
        } catch (_: StorageException) {
            try {
                answer { api(credential).revokeAccessToken(credential.tokenId) }
            } catch (_: ServerProblemException) {
                // Best effort: the operator hears that signing in failed and can still revoke it in the web app.
            }
            throw SignInException(SignInProblem.NotStored)
        }
    }

    private suspend fun <T> ask(request: suspend () -> Response<T>): Response<T> =
        try {
            answer(request)
        } catch (e: ServerProblemException) {
            fail(e.problem)
        }

    private fun fail(problem: ServerProblem): Nothing = throw SignInException(SignInProblem.Server(problem))

    /** A refusal in Shepherd's words means the two disagree on the API. */
    private fun unexpected(answer: Response<*>): Nothing =
        if (answer.code() != 404 && answer.shepherdError() != null) throw SignInException(SignInProblem.Mismatch)
        else fail(ServerProblem.NotShepherd)

    companion object {
        /** What the contract allows, counted in UTF-16 units as the server does. */
        private const val NAME_MAX = 64
        private val Token = Regex("shp_[\\x21-\\x7E]+")

        fun tokenName(device: String): String {
            val prefix = "Shepherd for Android ("
            return "$prefix${fitting(device, NAME_MAX - prefix.length - 1)})"
        }

        /** Shortened by whole characters, so no emoji is cut in half. */
        private fun fitting(text: String, max: Int): String {
            if (text.length <= max) return text
            val characters = BreakIterator.getCharacterInstance().apply { setText(text) }
            return text.substring(0, if (characters.isBoundary(max)) max else characters.preceding(max))
        }
    }
}

/** Holds the login cookie until the token is minted, and goes away with the client. */
private class OneLoginCookies : CookieJar {
    private var cookies = emptyList<Cookie>()

    @Synchronized
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        this.cookies = cookies
    }

    @Synchronized override fun loadForRequest(url: HttpUrl): List<Cookie> = cookies.filter { it.matches(url) }
}
