package run.shepherd.android.server

import java.io.IOException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.toJavaDuration
import kotlinx.serialization.SerializationException
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.ReplyRequest
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionReplyResult

/** Why a reply isn't known to have reached the agent. */
sealed interface SendProblem {
    /** The agent isn't running, couldn't be resumed or showed no prompt. Nothing was sent. */
    data object NotReached : SendProblem

    /** The text is in the agent's prompt, but it was not submitted. */
    data object NotSubmitted : SendProblem

    /** The request left, and no answer came back. */
    data object Unconfirmed : SendProblem

    /** Shepherd said no, in its own words. */
    data class Refused(val reason: String) : SendProblem

    data class Server(val problem: ServerProblem) : SendProblem

    /** Whether the agent may have the message all the same. */
    val mayHaveArrived: Boolean
        get() =
            when (this) {
                NotSubmitted,
                Unconfirmed -> true
                NotReached,
                is Refused -> false
                is Server -> problem != ServerProblem.Unreachable
            }
}

/** What the app reads from and sends to one session. */
class SessionApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val replies: DefaultApi,
    private val onSignInExpired: () -> Unit,
) {
    /** @throws ServerProblemException */
    suspend fun messages(id: String): SessionMessages = reading {
        api.getSessionMessages(id, limit = 50, includeUser = true, includeTools = true)
    }

    /** Oldest first. The server answers an unreadable transcript with an empty list. @throws ServerProblemException */
    suspend fun activity(id: String): List<ActivityEntry> = reading { api.getSessionActivity(id) }

    private suspend fun <T> reading(request: suspend () -> Response<T>): T =
        try {
            read(request)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    /** Sends [text] to the agent and resumes a stopped session first. Null when it was delivered. */
    suspend fun reply(id: String, text: String): SendProblem? {
        val response =
            try {
                replies.replySession(id, ReplyRequest(text, resume = true))
            } catch (_: SerializationException) {
                return SendProblem.Server(ServerProblem.NotShepherd)
            } catch (e: IOException) {
                return if (e.answerLost()) SendProblem.Unconfirmed else SendProblem.Server(ServerProblem.Unreachable)
            }
        return problem(response)
    }

    private fun problem(response: Response<SessionReplyResult>): SendProblem? {
        if (response.body()?.ok == true) return null
        if (response.code() >= 500) return SendProblem.Server(ServerProblem.ServerFailure(response.code()))
        val refusal = response.refusal() ?: return SendProblem.Server(ServerProblem.NotShepherd)
        if (response.code() == 401) onSignInExpired()
        return when {
            response.code() == 404 -> SendProblem.NotReached
            refusal.code == "reply_pasted_not_submitted" -> SendProblem.NotSubmitted
            else -> SendProblem.Refused(refusal.error)
        }
    }
}

/** The connection stood, so the server may have acted on the request. */
private class AnswerLostException(cause: IOException) : IOException(cause)

/** Whether a request through [sendingOnce] failed only after it had left. */
internal fun IOException.answerLost(): Boolean =
    generateSequence<Throwable>(this) { it.cause }.any { it is AnswerLostException }

/** Resuming a session takes a while. Shorter than the server's own limit (slowRequestTimeoutSec). */
internal val REPLY_LIMIT = 120.seconds

/**
 * For requests that must not be repeated blindly, such as those that type into an agent's prompt. A network interceptor only runs once the connection stands, which tells a request
 * that never left from one whose answer was lost. It reads the whole answer for the same reason.
 */
internal fun OkHttpClient.sendingOnce(limit: Duration): OkHttpClient =
    newBuilder()
        .callTimeout(limit.toJavaDuration())
        .readTimeout(limit.toJavaDuration())
        .retryOnConnectionFailure(false)
        .addNetworkInterceptor { chain ->
            try {
                val response = chain.proceed(chain.request())
                val body = response.body
                response.newBuilder().body(body.bytes().toResponseBody(body.contentType())).build()
            } catch (e: IOException) {
                throw AnswerLostException(e)
            }
        }
        .build()
