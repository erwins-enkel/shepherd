package run.shepherd.android.server

import kotlinx.serialization.SerializationException
import okhttp3.ResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.CodexUpdateStatus
import run.shepherd.android.api.models.HerdrRestartRequest
import run.shepherd.android.api.models.HerdrUpdateStatus
import run.shepherd.android.api.models.RunnerUpdateAccepted
import run.shepherd.android.api.models.RunnerUpdateConflict
import run.shepherd.android.api.models.UpdateAccepted
import run.shepherd.android.api.models.UpdateApplyRequest
import run.shepherd.android.api.models.UpdateConflict
import run.shepherd.android.api.models.UpdateDeployState
import run.shepherd.android.api.models.UpdateDirtyStatus
import run.shepherd.android.api.models.UpdateStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.updates.RunnerAction
import run.shepherd.android.updates.RunnerServer
import run.shepherd.android.updates.UpdateServer
import run.shepherd.android.updates.UpdateStart

/** Updates of the server itself and of the programs its agents run in. */
class UpdateApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : UpdateServer, RunnerServer {
    override suspend fun status(): UpdateStatus = reading { api.getUpdateStatus() }

    override suspend fun dirty(): UpdateDirtyStatus = reading { api.getUpdateDirty() }

    override suspend fun log(): UpdateDeployState = reading { api.getUpdateLog() }

    override suspend fun herdr(): HerdrUpdateStatus = reading { api.getHerdrUpdate() }

    override suspend fun codex(): CodexUpdateStatus = reading { api.getCodexUpdate() }

    override suspend fun start(discardSig: String?): Written<UpdateStart> {
        var stale: UpdateDirtyStatus? = null
        val body = if (discardSig == null) UpdateApplyRequest() else UpdateApplyRequest(discard = true, sig = discardSig)
        val written: Written<UpdateAccepted> =
            written(
                onSignInExpired,
                {
                    once.applyUpdate(body).inspectingConflict { text ->
                        val conflict = ShepherdJson.decodeFromString<UpdateConflict>(text)
                        if (conflict.error == "stale") stale = conflict.dirty
                    }
                },
            ) {
                it.ok
            }
        return stale?.let { Written.Done(UpdateStart.Stale(it)) } ?: written.map { UpdateStart.Started }
    }

    override suspend fun apply(action: RunnerAction): Written<Unit> {
        var notStarted = false
        val written: Written<RunnerUpdateAccepted> =
            written(
                onSignInExpired,
                {
                    when (action) {
                        RunnerAction.UpdateHerdr -> once.applyHerdrUpdate()
                        RunnerAction.DowngradeHerdr -> once.applyHerdrDowngrade()
                        RunnerAction.DowngradeSandbox -> once.applyHerdrSandboxDowngrade()
                        is RunnerAction.RestartHerdr -> once.restartHerdrServer(HerdrRestartRequest(true, action.installed, action.server))
                        RunnerAction.UpdateCodex -> once.applyCodexUpdate()
                    }.inspectingConflict { text ->
                        val conflict = ShepherdJson.decodeFromString<RunnerUpdateConflict>(text)
                        // Without an `error` it isn't a refusal like the others.
                        notStarted = conflict.ok == false && conflict.error == null
                    }
                },
            ) {
                it.ok
            }
        return if (notStarted) Written.Refused("runner_update_not_started") else written.map {}
    }

    /** Lets [read] see the body of a 409, which can be read only once, and leaves the response as it was. */
    private fun <T> Response<T>.inspectingConflict(read: (String) -> Unit): Response<T> {
        if (code() != 409) return this
        val body: ResponseBody = errorBody() ?: return this
        val text = body.string()
        try {
            read(text)
        } catch (_: SerializationException) {
            // Not Shepherd's: whoever asks for the refusal finds that out.
        }
        return Response.error(text.toResponseBody(body.contentType()), raw())
    }

    private suspend fun <T> reading(request: suspend () -> Response<T>): T =
        try {
            read(request)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }
}
