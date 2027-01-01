package run.shepherd.android.server

import java.io.IOException
import java.net.ProtocolException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.OkHttpClient
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.Error
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.Recap
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.machines.MachineRefusal

sealed interface ServerProblem {
    /** No answer: refused, timed out, unknown host, TLS failure. */
    data object Unreachable : ServerProblem

    /** Something answered, but not a Shepherd. */
    data object NotShepherd : ServerProblem

    data class ServerFailure(val status: Int) : ServerProblem
}

/** Carries no cause: a JSON error quotes the answer, which may hold a token. */
class ServerProblemException(val problem: ServerProblem) : Exception(problem.toString())

/**
 * The server's answer below 500, whatever its status.
 *
 * @throws ServerProblemException
 */
internal suspend fun <T> answer(request: suspend () -> Response<T>): Response<T> {
    val response =
        try {
            request()
        } catch (_: SerializationException) {
            throw ServerProblemException(ServerProblem.NotShepherd)
        } catch (_: ProtocolException) {
            // Whatever listens there does not speak HTTP.
            throw ServerProblemException(ServerProblem.NotShepherd)
        } catch (_: IOException) {
            throw ServerProblemException(ServerProblem.Unreachable)
        }
    if (response.code() >= 500) throw ServerProblemException(ServerProblem.ServerFailure(response.code()))
    return response
}

/** Shepherd refused the token. */
internal class SignInExpiredException : Exception()

/**
 * What a read delivered.
 *
 * @throws ServerProblemException or [SignInExpiredException]
 */
internal suspend fun <T> read(request: suspend () -> Response<T>): T {
    val response = answer(request)
    if (response.code() == 401 && response.shepherdError() != null) throw SignInExpiredException()
    return response.body()?.takeIf { response.isSuccessful } ?: throw ServerProblemException(ServerProblem.NotShepherd)
}

/** The session's pull request, or null when its repository has no forge. It throws like [read]. */
internal suspend fun DefaultApi.readGit(id: String): GitState? {
    val response = answer { getSessionGit(id) }
    // The error can be read only once, and a 404 of any other kind is a failure as well.
    return if (response.code() != 404) read { response }
    else if (response.shepherdError() == NO_FORGE) null
    else throw ServerProblemException(ServerProblem.NotShepherd)
}

/** The session's recap with everything in it, or null when it has none. It throws like [read]. */
internal suspend fun DefaultApi.readRecap(id: String): Recap? {
    val response = answer { getSessionRecap(id) }
    // A 404 that isn't Shepherd's says nothing about the recap.
    return if (response.code() != 404) read { response }
    else if (response.shepherdError() != null) null
    else throw ServerProblemException(ServerProblem.NotShepherd)
}

private const val NO_FORGE = "no forge for this repo"

/** The `error` of a refusal, or null when it isn't one of Shepherd's. */
internal fun Response<*>.shepherdError(): String? = refusal()?.error

/** What Shepherd says instead of an answer. */
internal class Refusal(
    val error: String,
    val code: String?,
    /** Why a connected machine gave no usable answer. The contract doesn't list it. */
    val reason: String?,
    /** That machine's name. */
    val machine: String?,
    /** What is in the way of running a task on a machine. */
    val placement: MachineRefusal?,
)

/** The refusal with its code, or null when it isn't one of Shepherd's. It can be read only once. */
internal fun Response<*>.refusal(): Refusal? =
    try {
        errorBody()?.string()?.let { body ->
            val error = ShepherdJson.decodeFromString<Error>(body)
            val all = ShepherdJson.parseToJsonElement(body) as JsonObject
            fun text(name: String) = (all[name] as? JsonPrimitive)?.contentOrNull
            Refusal(error.error, error.code, text("reason"), text("machine"), MachineRefusal.of(all))
        }
    } catch (_: SerializationException) {
        null
    } catch (_: IOException) {
        null
    }

/** Requests that carry a password, code or token never follow a redirect to somewhere else. */
internal fun OkHttpClient.withoutRedirects(): OkHttpClient.Builder =
    newBuilder().followRedirects(false).followSslRedirects(false)

/** This client, signed in with an access token. */
internal fun OkHttpClient.signedIn(credential: StoredCredential): OkHttpClient =
    withoutRedirects()
        .addInterceptor { chain ->
            chain.proceed(chain.request().newBuilder().header("Authorization", "Bearer ${credential.token}").build())
        }
        .build()
