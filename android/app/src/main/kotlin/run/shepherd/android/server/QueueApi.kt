package run.shepherd.android.server

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.serialization.SerializationException
import okhttp3.ResponseBody.Companion.toResponseBody
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.BacklogMergeBody
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DependabotCommandBody
import run.shepherd.android.api.models.DependabotRebaseBody
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.HeldSpawnRequest
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettingsPatch
import run.shepherd.android.api.models.MergeConfirmRefusal
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.Ok
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SettingsPatch
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextIssueRef
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrFixRequest
import run.shepherd.android.api.models.UpNextPrSyncRequest
import run.shepherd.android.api.models.UpNextStartIssueRef
import run.shepherd.android.api.models.UpNextStartItem
import run.shepherd.android.api.models.UpNextStartRequest
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.client.createResult
import run.shepherd.android.queues.LaunchFacts
import run.shepherd.android.queues.StartChoice
import run.shepherd.android.task.Repositories

/** What a read delivered that names the version the app already has. */
sealed interface Versioned<out T> {
    data class New<T>(val value: T, val etag: String?) : Versioned<T>

    data object Same : Versioned<Nothing>
}

/** How the server answered a merge. */
sealed interface PrMergeAnswer {
    data object Merged : PrMergeAnswer

    data object InProgress : PrMergeAnswer

    /** Nothing was merged: it is someone else's turn, or what was confirmed is out of date. */
    data class Asks(val refusal: MergeConfirmRefusal) : PrMergeAnswer

    /** It failed on the way, and may have gone through all the same. */
    data class Unclear(val reason: String) : PrMergeAnswer
}

/**
 * What could start next, what is finished and what is still owed.
 *
 * The reads throw [ServerProblemException]. Every write is sent once.
 */
interface QueueServer {
    /** The value is null while the server has no recommendations yet. [compute] lets it look for newer ones. */
    suspend fun upNext(compute: Boolean, etag: String?): Versioned<UpNextCachedSnapshot?>

    /** Asks for new recommendations, those of rarely used repositories included. They are announced later. */
    suspend fun recompute()

    suspend fun held(): List<HeldQueueEntry>

    /** Null from a server without this setting. */
    suspend fun filter(): IssueFilterSettings?

    suspend fun finished(etag: String?): Versioned<List<Session>>

    suspend fun recaps(): Map<String, Recap>

    /** With its blocks; null when there is none. */
    suspend fun recap(id: String): Recap?

    suspend fun owed(): List<PostMergeSteps>

    suspend fun issueBody(repo: String, number: Long): String

    suspend fun prBody(repo: String, number: Long): String

    /** The pull request as it is on the forge now; null when it no longer waits for the operator. */
    suspend fun syncPr(repo: String, number: Long): UpNextPr?

    /** What decides which CLI works. */
    suspend fun launchFacts(): LaunchFacts

    /** [queue] lets them wait until fewer agents are working. */
    suspend fun start(items: List<UpNextItem>, choice: StartChoice?, queue: Boolean): Written<UpNextStartResult>

    suspend fun mergePr(
        repo: String,
        number: Long,
        confirmed: MergeConfirmation,
        method: MergeMethod?,
        deleteBranch: Boolean,
    ): Written<PrMergeAnswer>

    suspend fun fixPr(repo: String, number: Long): Written<Session>

    suspend fun rebasePr(repo: String, number: Long): Written<Unit>

    /** Has Dependabot carry out [command]. On a grouped pull request an ignore names its [dependency]. */
    suspend fun commandPr(
        repo: String,
        number: Long,
        command: DependabotCommandBody.Command,
        dependency: String?,
    ): Written<Unit>

    /** What a session starts from when nothing else is said. */
    suspend fun defaultBranch(repo: String): String

    suspend fun create(request: CreateSessionRequest): Written<CreateSessionResult>

    suspend fun spawnHeld(id: String): Written<Session>

    /** False when the task no longer waits. */
    suspend fun updateHeld(id: String, request: CreateSessionRequest): Written<Boolean>

    suspend fun branches(repo: String): BranchListing

    suspend fun discardHeld(id: String): Written<Unit>

    suspend fun restore(id: String): Written<Session>

    suspend fun tickStep(id: String, step: String, done: Boolean): Written<Unit>

    suspend fun dismissSteps(id: String): Written<Unit>

    /** What an agent is told about the steps that are still open. Asking changes nothing. */
    suspend fun owedPrompt(id: String): Written<String>

    /** Sends that to the session's agent, and turns its autopilot off. */
    suspend fun handOff(id: String): Written<Unit>

    suspend fun saveFilter(patch: IssueFilterSettingsPatch): Written<IssueFilterSettings?>
}

class QueueApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    /** The same, for what starts an agent or waits for the forge. */
    private val slow: DefaultApi,
    private val actions: ActionServer,
    private val onSignInExpired: () -> Unit,
) : QueueServer {
    override suspend fun upNext(compute: Boolean, etag: String?): Versioned<UpNextCachedSnapshot?> =
        versioned({ api.peekUpNext(if (compute) null else DefaultApi.PeekPeekUpNext._1, etag) }) { it }

    override suspend fun recompute() {
        reading { read { api.refreshUpNext() } }
    }

    override suspend fun held() = reading { read { api.listHeld() } }

    override suspend fun filter() = reading { read { api.getSettings() } }.issueFilter

    override suspend fun finished(etag: String?) =
        versioned({ api.listDoneSessions(etag) }) { it ?: throw ServerProblemException(ServerProblem.NotShepherd) }

    override suspend fun recaps() = reading { read { api.listRecaps() } }

    override suspend fun recap(id: String): Recap? = reading { api.readRecap(id) }

    override suspend fun owed() = reading { read { api.listOutstandingManualSteps() } }

    override suspend fun issueBody(repo: String, number: Long) = reading { read { api.getUpNextBody(repo, number) } }.body

    override suspend fun prBody(repo: String, number: Long) = reading { read { api.getUpNextPrBody(repo, number) } }.body

    override suspend fun syncPr(repo: String, number: Long) =
        reading { read { slow.syncUpNextPr(UpNextPrSyncRequest(repo, number)) } }.pr

    override suspend fun launchFacts() = coroutineScope {
        val diagnostics = async { reading { read { api.getDiagnostics() } } }
        LaunchFacts(settings = reading { read { api.getSettings() } }, diagnostics = diagnostics.await())
    }

    override suspend fun start(items: List<UpNextItem>, choice: StartChoice?, queue: Boolean): Written<UpNextStartResult> {
        val request =
            UpNextStartRequest(
                items.map { UpNextStartItem(it.repoPath, UpNextStartIssueRef(it.issueRef.number, it.issueRef.url, it.issueRef.title)) },
                agentProvider = choice?.provider,
                queue = true.takeIf { queue },
                model = choice?.model,
                effort = choice?.effort,
            )
        // That nothing could be started comes as an error with the usual body.
        return writing({ slow.startUpNext(request).readingAt<UpNextStartResult>(502) })
    }

    override suspend fun mergePr(
        repo: String,
        number: Long,
        confirmed: MergeConfirmation,
        method: MergeMethod?,
        deleteBranch: Boolean,
    ): Written<PrMergeAnswer> =
        written(
            onSignInExpired,
            { slow.mergeBacklogPr(BacklogMergeBody(repo, number, method, deleteBranch, confirmed)).merged() },
            { e ->
                Written.Done(
                    if (e.code == "merge_enqueued" || e.code == "merge_pending") PrMergeAnswer.InProgress
                    else PrMergeAnswer.Unclear(e.error)
                )
            },
        )

    /** A question about whose turn it is comes as an error with a body of its own. */
    private fun Response<Ok>.merged(): Response<PrMergeAnswer> {
        if (isSuccessful) return Response.success(if (body()?.ok == true) PrMergeAnswer.Merged else null)
        val body = errorBody()?.string().orEmpty()
        val asked =
            try {
                ShepherdJson.decodeFromString<MergeConfirmRefusal>(body).takeIf { code() == 409 && it.code in questions }
            } catch (_: SerializationException) {
                null
            }
        return if (asked != null) Response.success(PrMergeAnswer.Asks(asked)) else Response.error(body.toResponseBody(), raw())
    }

    override suspend fun fixPr(repo: String, number: Long) =
        writing({ slow.startUpNextPrFix(UpNextPrFixRequest(repo, number)) }, ::nothingDone).map { it.session }

    override suspend fun rebasePr(repo: String, number: Long) =
        writing({ slow.requestDependabotRebase(DependabotRebaseBody(repo, number)) }) { it.ok }.map {}

    override suspend fun commandPr(
        repo: String,
        number: Long,
        command: DependabotCommandBody.Command,
        dependency: String?,
    ) =
        writing({ slow.requestDependabotCommand(DependabotCommandBody(repo, number, command, dependency)) }) { it.ok }
            .map {}

    override suspend fun defaultBranch(repo: String) =
        Repositories.baseBranch(reading { read { api.listBranches(repo) } })

    override suspend fun create(request: CreateSessionRequest): Written<CreateSessionResult> {
        val result = writing({ slow.createResult(request) }, ::nothingDone)
        // Shepherd's own answer, but it says that the session may be running.
        return if (result is Written.Refused && result.code in unclear) Written.Lost else result
    }

    override suspend fun spawnHeld(id: String) = writing({ slow.spawnHeld(id, HeldSpawnRequest()) }, ::nothingDone)

    override suspend fun updateHeld(id: String, request: CreateSessionRequest): Written<Boolean> =
        writing({
            val answer = once.updateHeld(id, request)
            when {
                answer.isSuccessful -> Response.success(true)
                answer.code() == 404 && answer.shepherdError() != null -> Response.success(false)
                else -> Response.error(answer.errorBody() ?: "".toResponseBody(), answer.raw())
            }
        })

    override suspend fun branches(repo: String) = reading { read { api.listBranches(repo) } }

    override suspend fun discardHeld(id: String) = writing({ once.discardHeld(id) }) { it.ok }.map {}

    override suspend fun restore(id: String) = writing({ slow.restoreSession(id) })

    override suspend fun tickStep(id: String, step: String, done: Boolean) = actions.tickStep(id, step, done)

    override suspend fun owedPrompt(id: String) = writing({ api.owedStepsPrompt(id) }).map { it.prompt }

    override suspend fun handOff(id: String) = writing({ slow.handOffOwedSteps(id) }).map {}

    override suspend fun dismissSteps(id: String) =
        writing({ once.dismissManualSteps(id) }) { it.sessionId == id && it.clearedAt != null }.map {}

    override suspend fun saveFilter(patch: IssueFilterSettingsPatch) =
        writing({ once.patchSettings(SettingsPatch(issueFilter = patch)) }).map { it.issueFilter }

    private suspend fun <T, R> versioned(request: suspend () -> Response<T>, value: (T?) -> R): Versioned<R> = reading {
        val response = answer(request)
        if (response.code() == 304) return@reading Versioned.Same
        // Throws what is wrong with it.
        if (!response.isSuccessful) read { response }
        Versioned.New(value(response.body()), response.headers()["ETag"])
    }

    private suspend fun <T> reading(request: suspend () -> T): T =
        try {
            request()
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    private suspend fun <T> writing(
        request: suspend () -> Response<T>,
        onServerError: (Refusal) -> Written<T>? = { null },
        valid: (T) -> Boolean = { true },
    ): Written<T> = written(onSignInExpired, request, onServerError, valid)

    /** For the calls that leave everything as it was when they fail. */
    private fun nothingDone(error: Refusal): Written.Refused = Written.Refused(error.code, error.error)

    private companion object {
        val unclear = setOf("remote_dispatch_unknown", "dispatch_interrupted", "remote_dispatch_cancel_pending")
        val questions =
            setOf(MergeConfirmRefusal.Code.merge_confirm_required, MergeConfirmRefusal.Code.merge_confirm_stale)
    }
}

/** This answer as a success if it came with [status] and has the body of one. */
internal inline fun <reified T> Response<T>.readingAt(status: Int): Response<T> {
    if (code() != status) return this
    val body = errorBody()?.string().orEmpty()
    return try {
        Response.success(ShepherdJson.decodeFromString<T>(body))
    } catch (_: SerializationException) {
        Response.error(body.toResponseBody(), raw())
    }
}
