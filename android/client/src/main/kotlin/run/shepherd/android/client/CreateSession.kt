package run.shepherd.android.client

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import retrofit2.HttpException
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.RedirectRequest
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.TaskTarget

/** What `createSession` did with the task. */
sealed interface CreateSessionResult {
    /** 201: the session runs. */
    data class Created(val session: Session) : CreateSessionResult

    /** 200: nothing was started, the task waits. */
    data class Held(val task: HeldTask) : CreateSessionResult
}

/**
 * Creates a session. The contract answers two different bodies and only the status tells them
 * apart, so the generated operation returns raw JSON.
 *
 * @throws HttpException for an error status
 * @throws SerializationException for a success this app cannot read
 */
suspend fun DefaultApi.createSessionResult(
    request: CreateSessionRequest,
    spawnId: String? = null,
    idempotencyKey: String? = null,
): CreateSessionResult = createSession(request, spawnId, idempotencyKey).toCreateSessionResult()

/** As [createSessionResult], but an error status is left in the response. */
suspend fun DefaultApi.createResult(request: CreateSessionRequest): Response<CreateSessionResult> =
    createSession(request).keepingErrors()

/** Runs a waiting task on [machine]. It answers what a create does; an error status is left in the response. */
suspend fun DefaultApi.redirectResult(dispatch: String, machine: String): Response<CreateSessionResult> =
    redirectRemoteDispatch(dispatch, RedirectRequest(TaskTarget(machine))).keepingErrors()

private fun Response<JsonElement>.keepingErrors(): Response<CreateSessionResult> {
    val error = errorBody()
    return if (error != null) Response.error(error, raw()) else Response.success(toCreateSessionResult(), raw())
}

private fun Response<JsonElement>.toCreateSessionResult(): CreateSessionResult {
    if (!isSuccessful) throw HttpException(this)
    val body = body() ?: throw SerializationException("the start was answered with ${code()} and no body")
    return when (code()) {
        200 -> CreateSessionResult.Held(ShepherdJson.decodeFromJsonElement(body))
        201 -> CreateSessionResult.Created(ShepherdJson.decodeFromJsonElement(body))
        else -> throw SerializationException("the start was answered with an undocumented ${code()}")
    }
}
