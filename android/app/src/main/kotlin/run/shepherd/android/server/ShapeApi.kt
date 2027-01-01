package run.shepherd.android.server

import java.io.IOException
import kotlinx.serialization.SerializationException
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.ShapeBriefRequest
import run.shepherd.android.api.models.ShapeHint
import run.shepherd.android.api.models.ShapeHintRequest
import run.shepherd.android.api.models.ShapeRequest
import run.shepherd.android.api.models.ShapeRound

sealed interface ShapeProblem {
    data object EmptyPrompt : ShapeProblem

    data object SpawnFailed : ShapeProblem

    /** The server has no key for it. */
    data object Unavailable : ShapeProblem

    /** The round never came back. */
    data object Timeout : ShapeProblem

    /** There are questions and answers, but no brief. */
    data object NoBrief : ShapeProblem

    data class Server(val problem: ServerProblem) : ShapeProblem

    /** The same round may work the next time, and the task can do without it. */
    val recoverable: Boolean
        get() = this == Timeout || this == SpawnFailed || this is Server
}

class ShapeException(val problem: ShapeProblem) : Exception(problem.toString())

/** Sharpens a prompt. */
interface ShapeServer {
    /** Reads the repo and comes back with questions. Takes up to three minutes. @throws ShapeException */
    suspend fun shape(request: ShapeRequest): ShapeRound

    /** The prompt that follows from the answers. @throws ShapeException */
    suspend fun brief(request: ShapeBriefRequest): String

    /** Whether the prompt names a fix before the problem. False also when that isn't known. */
    suspend fun prescribes(prompt: String): Boolean
}

class ShapeApi
internal constructor(
    private val api: DefaultApi,
    /** Both built on [sendingOnce]. */
    private val once: DefaultApi,
    private val slow: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : ShapeServer {
    override suspend fun shape(request: ShapeRequest): ShapeRound {
        val response =
            try {
                slow.shapeTask(request)
            } catch (_: SerializationException) {
                throw ShapeException(ShapeProblem.Server(ServerProblem.NotShepherd))
            } catch (e: IOException) {
                throw ShapeException(if (e.answerLost()) ShapeProblem.Timeout else ShapeProblem.Server(ServerProblem.Unreachable))
            }
        response.body()?.takeIf { response.isSuccessful }?.let { return it }
        throw ShapeException(problem(response))
    }

    private fun problem(response: Response<*>): ShapeProblem {
        val error = response.shepherdError()
        if (response.code() == 401 && error != null) onSignInExpired()
        return when (error) {
            "empty-prompt" -> ShapeProblem.EmptyPrompt
            "spawn-failed" -> ShapeProblem.SpawnFailed
            "unavailable" -> ShapeProblem.Unavailable
            "timeout" -> ShapeProblem.Timeout
            else ->
                ShapeProblem.Server(
                    if (response.code() >= 500) ServerProblem.ServerFailure(response.code()) else ServerProblem.NotShepherd
                )
        }
    }

    override suspend fun brief(request: ShapeBriefRequest): String =
        try {
            read { once.shapeBrief(request) }.brief
        } catch (_: ServerProblemException) {
            throw ShapeException(ShapeProblem.NoBrief)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ShapeException(ShapeProblem.NoBrief)
        }

    override suspend fun prescribes(prompt: String): Boolean =
        try {
            read { api.shapeHint(ShapeHintRequest(prompt)) }.hint == ShapeHint.prescribing
        } catch (_: ServerProblemException) {
            // Only a hint, and not worth an error.
            false
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            false
        }
}
