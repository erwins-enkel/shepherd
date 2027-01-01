package run.shepherd.android.server

import java.io.File
import java.io.IOException
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.toJavaDuration
import kotlinx.serialization.SerializationException
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response
import run.shepherd.android.R
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.AnswerAskRequest
import run.shepherd.android.api.models.AnswerAskResult
import run.shepherd.android.api.models.AnswerPromptRequest
import run.shepherd.android.api.models.AnswerPromptResult
import run.shepherd.android.api.models.GhPermissionAnswer
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.Ok
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.ReplyRequest
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionReplyResult
import run.shepherd.android.api.models.SharedRepoAnswer
import run.shepherd.android.api.models.SharedRepoRequest
import run.shepherd.android.grants.GrantServer
import run.shepherd.android.grants.RepoAnswer
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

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

    /** The session runs on the connected [machine], and the request didn't get through to it. */
    data class Machine(val machine: String, val why: MachineProblem) : SendProblem

    /** Whether the agent may have the message all the same. */
    val mayHaveArrived: Boolean
        get() =
            when (this) {
                NotSubmitted,
                Unconfirmed -> true
                NotReached,
                is Refused -> false
                is Server -> problem != ServerProblem.Unreachable
                is Machine -> why == MachineProblem.Timeout
            }
}

enum class MachineProblem {
    /** Its server knew that it can't reach it, and sent nothing. */
    Disconnected,

    /** It may still have done what it was asked. */
    Timeout,

    /** It no longer accepts its server's token. */
    Unauthorized,

    /** The session is on another machine by now, or on two. Nothing was sent. */
    OwnerChanged;

    fun words(machine: String): Words =
        when (this) {
            Disconnected -> words(R.string.remote_action_unreachable, machine)
            Timeout -> words(R.string.remote_action_timeout, machine)
            Unauthorized -> words(R.string.remote_action_unauthorized, machine)
            OwnerChanged -> words(R.string.remote_plan_changed)
        }
}

/**
 * What kept a request from a connected machine, or null when something else is wrong. A connection lost
 * midway and an answer nobody understands are neither: the machine may have acted, as after any other 5xx.
 */
internal val Refusal.machineProblem: MachineProblem?
    get() =
        when (code) {
            "remote_owner_changed",
            "remote_ambiguous" -> MachineProblem.OwnerChanged
            "machine_timeout" -> MachineProblem.Timeout
            "machine_unauthorized" -> MachineProblem.Unauthorized
            "machine_unreachable" -> MachineProblem.Disconnected.takeIf { reason == "disconnected" }
            else -> null
        }

/** What became of an answer to an agent's question or a terminal prompt. */
enum class AnswerOutcome {
    Delivered,

    /** What the agent got differs from what was chosen. */
    Mismatch,

    /** It was typed, and nothing shows that it counted. */
    Unverified,

    /** The question or prompt is no longer open. Nothing was typed. */
    Stale,

    /** Another answer for this session is being typed. */
    InFlight,

    /** Typing stopped partway. */
    Interrupted,

    /** The answer doesn't fit what is being asked. */
    Invalid,
    SessionGone,

    /** Shepherd said no. Nothing was typed. */
    Refused,

    /** The server doesn't reach the session's terminal. */
    TerminalUnreachable,

    /** The request never left. */
    Offline,

    /** The request left, and no usable answer came back. */
    Lost,
}

/** What the app reads from and sends to one session. */
class SessionApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val replies: DefaultApi,
    /** Built on [forUploads]. */
    private val uploads: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : GrantServer {
    /** @throws ServerProblemException */
    suspend fun messages(id: String): SessionMessages = reading {
        read { api.getSessionMessages(id, limit = 50, includeUser = true, includeTools = true) }
    }

    /** Oldest first. The server answers an unreadable transcript with an empty list. @throws ServerProblemException */
    suspend fun activity(id: String): List<ActivityEntry> = reading { read { api.getSessionActivity(id) } }

    /** Null when the repository has no forge, and so no pull requests. @throws ServerProblemException */
    suspend fun git(id: String): GitState? = reading { api.readGit(id) }

    /** With its visual blocks, which the list leaves out. Null when there is none. @throws ServerProblemException */
    suspend fun recap(id: String): Recap? = reading { api.readRecap(id) }

    private suspend fun <T> reading(request: suspend () -> T): T =
        try {
            request()
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    /**
     * Sends [text] to the agent. [resume] lets the server start any stopped agent first. Without it, the server
     * still does so for Codex and for a session paused by its usage limit. Null when it was delivered.
     */
    suspend fun reply(id: String, text: String, resume: Boolean = true): SendProblem? {
        val response =
            try {
                replies.replySession(id, ReplyRequest(text, resume = resume))
            } catch (_: SerializationException) {
                return SendProblem.Server(ServerProblem.NotShepherd)
            } catch (e: IOException) {
                return if (e.answerLost()) SendProblem.Unconfirmed else SendProblem.Server(ServerProblem.Unreachable)
            }
        return problem(response)
    }

    /** Puts a file where the session's agent can read it and returns its path there. @throws UploadException */
    suspend fun upload(id: String, file: File, name: String, type: String?, onProgress: (Long) -> Unit): String =
        uploads.upload(file, name, type, id, onSignInExpired, onProgress)

    /** Answers the open question request [toolUseId]. */
    suspend fun answerAsk(id: String, toolUseId: String, answers: List<RawAnswer>): AnswerOutcome =
        answering({ replies.answerAsk(id, AnswerAskRequest(toolUseId, answers)) }) {
            when (it.result) {
                AnswerAskResult.Result.verified -> AnswerOutcome.Delivered
                AnswerAskResult.Result.mismatch -> AnswerOutcome.Mismatch
                AnswerAskResult.Result.unverified,
                AnswerAskResult.Result.unknown_default_open_api -> AnswerOutcome.Unverified
            }
        }

    /** Types the option at index [option] into the open prompt [promptId]. */
    suspend fun answerPrompt(id: String, promptId: String, option: Int): AnswerOutcome =
        answering({ replies.answerPrompt(id, AnswerPromptRequest(promptId, option.toLong())) }) {
            when (it.result) {
                AnswerPromptResult.Result.answered -> AnswerOutcome.Delivered
                AnswerPromptResult.Result.unverified,
                AnswerPromptResult.Result.unknown_default_open_api -> AnswerOutcome.Unverified
            }
        }

    override suspend fun answerGhRequest(id: String, granted: Boolean): Written<Unit> {
        val outcome = if (granted) GhPermissionAnswer.Outcome.granted else GhPermissionAnswer.Outcome.denied
        return granting { replies.answerGhPermissionRequest(id, GhPermissionAnswer(outcome)).goneIsDone() }
    }

    /** A 404 without a code: the request was answered somewhere else, so there is nothing left to do. */
    private fun Response<Ok>.goneIsDone(): Response<Ok> {
        if (code() != 404) return this
        val body = errorBody()?.bytes() ?: return this
        fun again() = Response.error<Ok>(body.toResponseBody(), raw())
        val refusal = again().refusal()
        return if (refusal != null && refusal.code == null) Response.success(Ok(true)) else again()
    }

    override suspend fun answerRepoRequest(id: String, request: SharedRepoRequest, answer: RepoAnswer): Written<Unit> {
        val body =
            if (answer == RepoAnswer.Deny) SharedRepoAnswer(request.id, SharedRepoAnswer.Outcome.denied)
            else
                SharedRepoAnswer(
                    request.id,
                    SharedRepoAnswer.Outcome.granted,
                    request.access ?: RepoAccess.read,
                    remember = answer == RepoAnswer.Always,
                )
        return granting { replies.answerSharedRepoRequest(id, body) }
    }

    override suspend fun revokeGhGrant(id: String, permission: String) = granting { replies.revokeGhGrant(id, permission) }

    override suspend fun revokeRepoGrant(id: String, repo: String, access: RepoAccess) =
        granting { replies.revokeSharedRepoGrant(id, repo, access) }

    override suspend fun resolveQuota(id: String, resume: Boolean): Written<PlanQuotaStatus> =
        written(
                onSignInExpired,
                { if (resume) replies.resumePlanQuota(id) else replies.dismissPlanQuota(id) },
                ::beforeTheMachine,
            ) {
                it.ok
            }
            .map { it.status }

    /** With these, a failure at GitHub comes with a code and leaves the request or grant as it was. */
    private suspend fun granting(request: suspend () -> Response<Ok>): Written<Unit> =
        written(
                onSignInExpired,
                request,
                { e ->
                    beforeTheMachine(e)
                        ?: Written.Refused(e.code, e.error).takeIf { e.code?.startsWith("machine_") == false }
                },
            ) {
                it.ok
            }
            .map {}

    /** The request didn't get as far as the machine the session runs on. */
    private fun beforeTheMachine(error: Refusal): Written.Refused? =
        Written.Refused(error.code, error.error).takeIf {
            error.machineProblem != null && error.machineProblem != MachineProblem.Timeout
        }

    private suspend fun <T> answering(request: suspend () -> Response<T>, outcome: (T) -> AnswerOutcome): AnswerOutcome {
        val response =
            try {
                request()
            } catch (_: SerializationException) {
                return AnswerOutcome.Lost
            } catch (e: IOException) {
                return if (e.answerLost()) AnswerOutcome.Lost else AnswerOutcome.Offline
            }
        response.body()?.let { return outcome(it) }
        // Only Shepherd's own refusal says that nothing was typed.
        val refusal = response.refusal() ?: return AnswerOutcome.Lost
        when (refusal.machineProblem) {
            MachineProblem.Timeout -> return AnswerOutcome.Lost
            null -> if (response.code() >= 500) return AnswerOutcome.Lost
            else -> return AnswerOutcome.Refused
        }
        if (response.code() == 401) onSignInExpired()
        // An older server sends the code as the error only.
        return when (refusal.code ?: refusal.error) {
            "ask_not_open",
            "prompt_not_open" -> AnswerOutcome.Stale
            "ask_in_flight",
            "prompt_in_flight" -> AnswerOutcome.InFlight
            "ask_interrupted" -> AnswerOutcome.Interrupted
            "terminal_unreachable" -> AnswerOutcome.TerminalUnreachable
            else ->
                when (response.code()) {
                    400 -> AnswerOutcome.Invalid
                    404 -> AnswerOutcome.SessionGone
                    else -> AnswerOutcome.Refused
                }
        }
    }

    private fun problem(response: Response<SessionReplyResult>): SendProblem? {
        if (response.body()?.ok == true) return null
        val refusal = response.refusal()
        refusal?.machineProblem?.let { return SendProblem.Machine(refusal.machine.orEmpty(), it) }
        if (response.code() >= 500) return SendProblem.Server(ServerProblem.ServerFailure(response.code()))
        if (refusal == null) return SendProblem.Server(ServerProblem.NotShepherd)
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

/** For the sessions of the machine [host]: the server refuses if one of them belongs to another by now. */
internal fun OkHttpClient.expecting(host: String): OkHttpClient =
    newBuilder()
        .addInterceptor { it.proceed(it.request().newBuilder().header("X-Shepherd-Expected-Host", host).build()) }
        .build()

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
