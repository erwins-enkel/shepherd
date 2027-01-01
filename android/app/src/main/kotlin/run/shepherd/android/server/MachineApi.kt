package run.shepherd.android.server

import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.client.redirectResult

/** Tells where a task would run. Everything here throws a [ServerProblemException]. */
interface MachineServer {
    /** Null on a server that doesn't offer the choice, or not to this token. */
    suspend fun preview(request: PlacementRequest): PlacementPreview?

    /** What the task needs, read by an agent. */
    suspend fun derive(request: RequirementsDeriveRequest): RequirementsDerivation
}

/** Decides about a task that waits for its machine. */
interface WaitingServer {
    /** The task as it is now: canceled, or canceling until its machine answers. */
    suspend fun cancel(task: String): Written<RemoteDispatch>

    suspend fun redirect(task: String, machine: String): Written<CreateSessionResult>
}

class MachineApi
internal constructor(
    private val api: DefaultApi,
    /** Both built on [sendingOnce]. An agent reads the requirements, and a redirect starts one. */
    private val once: DefaultApi,
    private val slow: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : MachineServer, WaitingServer {
    override suspend fun preview(request: PlacementRequest): PlacementPreview? {
        val response = answer { api.previewPlacement(request) }
        return if (response.code() == 404 || response.code() == 403) null else delivered(response)
    }

    override suspend fun derive(request: RequirementsDeriveRequest): RequirementsDerivation =
        delivered(answer { slow.deriveRequirements(request) })

    override suspend fun cancel(task: String): Written<RemoteDispatch> =
        written(onSignInExpired, { once.cancelRemoteDispatch(task) })

    override suspend fun redirect(task: String, machine: String): Written<CreateSessionResult> =
        written(
            onSignInExpired,
            { slow.redirectResult(task, machine) },
            // Shepherd knows that it didn't start, unless it says that it doesn't.
            onServerError = { refusal ->
                if (refusal.code == "remote_dispatch_unknown") null
                else Written.Refused(refusal.code, refusal.error, refusal.placement)
            },
        )

    private suspend fun <T> delivered(response: Response<T>): T =
        try {
            read { response }
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }
}
