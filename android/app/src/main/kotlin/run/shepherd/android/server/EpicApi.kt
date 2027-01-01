package run.shepherd.android.server

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.CompletedEpicTarget
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixRequest
import run.shepherd.android.api.models.EpicAutoFixResult
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.Error
import run.shepherd.android.api.models.Ok
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RepoBootstrapOverride
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.epics.EpicKey

/** Which hold on an epic's base the operator lifts. */
enum class BaseHold {
    Base, Predecessor
}

/** What can be done with an epic whose children are all through. */
enum class LandingAction {
    Land, Dismiss, Acknowledge, AckMigrations, ResolveConflicts, RepairCi
}

/**
 * The epics of one server.
 *
 * The reads throw [ServerProblemException]. Every write is sent once. A refusal because something changed
 * meanwhile has the code [CONFLICT], unless the server named a better one.
 */
interface EpicServer {
    suspend fun epic(key: EpicKey): Epic

    suspend fun drain(): List<DrainStatus>

    suspend fun history(): List<CompletedEpic>

    /** What keeps the epic from starting on its own, and the ways out. */
    suspend fun autoFix(key: EpicKey): EpicAutoBlockers

    /** Where tasks of [repo] can run, this server first. */
    suspend fun machines(repo: String): List<SessionHost>

    /**
     * The value is null when the server didn't send the epic back. [supersede] null refuses to take over from
     * another leading epic; otherwise it says whether that one is queued next.
     */
    suspend fun patch(key: EpicKey, patch: EpicRunPatch, supersede: Supersede?): Written<Epic?>

    /** Lets the repository start one more child. Sent twice it can start two. */
    suspend fun approveNext(key: EpicKey): Written<Epic?>

    suspend fun releaseClaim(repo: String, issue: Long): Written<Unit>

    suspend fun applyFix(key: EpicKey, request: EpicAutoFixRequest): Written<EpicAutoFixResult>

    suspend fun overrideBase(key: EpicKey, hold: BaseHold): Written<Unit>

    suspend fun reworkBase(key: EpicKey): Written<Unit>

    suspend fun overrideBootstrap(repo: String): Written<Unit>

    suspend fun settle(key: EpicKey, action: LandingAction): Written<Unit>

    enum class Supersede {
        /** The epic that led so far is the next in the queue. */
        Requeue, Drop
    }

    companion object {
        const val CONFLICT = "conflict"
    }
}

class EpicApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    /** The same, for what starts an agent or waits for the forge. */
    private val slow: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : EpicServer {
    override suspend fun epic(key: EpicKey) = reading { api.getEpic(key.repo, key.parent) }

    override suspend fun drain() = reading { api.listDrain() }

    override suspend fun history() = reading { api.listEpicHistory() }

    override suspend fun autoFix(key: EpicKey) = reading { api.getEpicAutoFix(key.repo, key.parent) }

    override suspend fun machines(repo: String) =
        reading { api.previewPlacement(PlacementRequest(repoPath = repo)) }.machines.orEmpty()

    override suspend fun patch(key: EpicKey, patch: EpicRunPatch, supersede: EpicServer.Supersede?) =
        writing({
                slow.patchEpicRun(
                    key.repo,
                    key.parent,
                    patch,
                    requeueLeader = DefaultApi.RequeueLeaderPatchEpicRun._1.takeIf { supersede == EpicServer.Supersede.Requeue },
                    noSupersede = DefaultApi.NoSupersedePatchEpicRun._1.takeIf { supersede == null },
                )
            })
            .epic()

    override suspend fun approveNext(key: EpicKey) = writing({ slow.approveEpicNext(key.repo, key.parent) }).epic()

    /** The epic, or only that it worked. Anything else says nothing about what was done. */
    private fun Written<JsonElement>.epic(): Written<Epic?> {
        val value = (this as? Written.Done)?.value ?: return map { null }
        if (value is JsonObject && (value["ok"] as? JsonPrimitive)?.contentOrNull == "true") return Written.Done(null)
        return try {
            Written.Done(decode<Epic>(value))
        } catch (_: IllegalArgumentException) {
            Written.Lost
        }
    }

    override suspend fun releaseClaim(repo: String, issue: Long) =
        writing({ slow.updateIssueDrain(issue, repo, JsonObject(mapOf("operation" to JsonPrimitive("release")))) }, ::failed).map {}

    override suspend fun applyFix(key: EpicKey, request: EpicAutoFixRequest) =
        writing({ once.applyEpicAutoFix(key.repo, key.parent, request) })

    override suspend fun overrideBase(key: EpicKey, hold: BaseHold) =
        confirmed {
            val kind =
                when (hold) {
                    BaseHold.Base -> DefaultApi.KindOverrideEpicBaseHold.base
                    BaseHold.Predecessor -> DefaultApi.KindOverrideEpicBaseHold.predecessor
                }
            slow.overrideEpicBaseHold(key.repo, key.parent, kind)
        }

    override suspend fun reworkBase(key: EpicKey) = confirmed { slow.reworkEpicBase(key.repo, key.parent) }

    override suspend fun overrideBootstrap(repo: String) =
        writing({ once.overrideRepoBootstrap(repo, RepoBootstrapOverride(on = true)) }).map {}

    override suspend fun settle(key: EpicKey, action: LandingAction): Written<Unit> {
        val target = CompletedEpicTarget(key.repo, key.parent)
        return confirmed {
            when (action) {
                LandingAction.Land -> slow.landCompletedEpic(target)
                LandingAction.Dismiss -> once.dismissCompletedEpic(target)
                LandingAction.Acknowledge -> once.acknowledgeCompletedEpic(target)
                LandingAction.AckMigrations -> once.ackCompletedEpicMigrations(target)
                LandingAction.ResolveConflicts -> slow.resolveCompletedEpicConflicts(target)
                LandingAction.RepairCi -> slow.repairCompletedEpicCi(target)
            }
        }
    }

    private suspend fun confirmed(request: suspend () -> Response<Ok>): Written<Unit> =
        writing(request, ::failed) { it.ok }.map {}

    /** For the calls whose own error says that it didn't work. */
    private fun failed(error: Error): Written.Refused = Written.Refused(error.code, error.error)

    private suspend fun <T> reading(request: suspend () -> Response<T>): T =
        try {
            read(request)
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    private suspend fun <T> writing(
        request: suspend () -> Response<T>,
        onServerError: (Error) -> Written<T>? = { null },
        valid: (T) -> Boolean = { true },
    ): Written<T> = written(onSignInExpired, { request().withCode() }, onServerError, valid)

    /** These calls say what was wrong in `reason`, or by the status alone. */
    private fun <T> Response<T>.withCode(): Response<T> {
        if (isSuccessful) return this
        val text = errorBody()?.string().orEmpty()
        val body =
            try {
                ShepherdJson.parseToJsonElement(text) as? JsonObject
            } catch (_: SerializationException) {
                null
            }
        fun named(name: String) = (body?.get(name) as? JsonPrimitive)?.contentOrNull
        val code = named("code") ?: named("reason") ?: EpicServer.CONFLICT.takeIf { code() == 409 }
        val coded = if (body == null || code == null) text else JsonObject(body + ("code" to JsonPrimitive(code))).toString()
        return Response.error(coded.toResponseBody(), raw())
    }
}
