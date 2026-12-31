package run.shepherd.android.server

import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.AmendmentRequest
import run.shepherd.android.api.models.ArchiveSessionRequest
import run.shepherd.android.api.models.AutomationOverride
import run.shepherd.android.api.models.ClearMergedPreview
import run.shepherd.android.api.models.ClearMergedRequest
import run.shepherd.android.api.models.ClearMergedResult
import run.shepherd.android.api.models.ComposeLeftovers
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.Error
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergePrBody
import run.shepherd.android.api.models.ReadyRequest
import run.shepherd.android.api.models.RecapRegenerateStatus
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.RelaunchResult
import run.shepherd.android.api.models.RenameRequest
import run.shepherd.android.api.models.RenameResult
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.ResumeRequest
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.WorktreeStatus

enum class MergeStep {
    Merged,

    /** The forge took the merge and hasn't finished it. */
    InProgress,
}

/** What the session actions ask of the server. The reads throw [ServerProblemException]. */
interface ActionServer {
    suspend fun stop(id: String): Written<Unit>

    suspend fun resume(id: String): Written<Unit>

    suspend fun ready(id: String, ready: Boolean): Written<Unit>

    suspend fun recap(id: String): Written<Unit>

    suspend fun rename(id: String, name: String): Written<RenameResult>

    /** Whether the amendment reached the agent. */
    suspend fun amend(id: String, text: String, steer: Boolean): Written<Boolean>

    suspend fun relaunch(id: String, changes: RelaunchRequest): Written<RelaunchResult>

    suspend fun replace(id: String, choice: ComposeReplaceRequest): Written<Session>

    suspend fun autopilot(id: String, on: Boolean): Written<Unit>

    suspend fun autoMerge(id: String, on: Boolean): Written<Unit>

    /** Merges exactly the pull request that was [confirmed], and deletes its branch. */
    suspend fun merge(id: String, confirmed: MergeConfirmation): Written<MergeStep>

    suspend fun close(id: String): Written<Unit>

    /** Ends the session and the processes with these keys. */
    suspend fun archive(id: String, reap: List<String>?): Written<Unit>

    suspend fun clearMerged(ids: List<String>): Written<ClearMergedResult>

    suspend fun mergedPreview(): ClearMergedPreview

    suspend fun leftovers(id: String): ComposeLeftovers

    /** Null when the repository has no forge, and so no pull requests. */
    suspend fun git(id: String): GitState?

    suspend fun worktree(id: String): WorktreeStatus

    suspend fun repoConfig(repo: String): RepoConfig

    /** Without the hidden ones. */
    suspend fun repos(): List<Repo>

    /** Whether the server's Claude account can run Mythos. */
    suspend fun mythosAvailable(): Boolean
}

class ActionApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    /** The same, for what starts or ends an agent or waits for the forge. */
    private val slow: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : ActionServer {
    override suspend fun stop(id: String) = writing({ once.interruptSession(id) }) { it.ok }.map {}

    override suspend fun resume(id: String) = writing({ slow.resumeSession(id, ResumeRequest(force = true)) }).map {}

    override suspend fun ready(id: String, ready: Boolean) =
        writing({ once.setSessionReady(id, ReadyRequest(ready)) }) { it.ok }.map {}

    override suspend fun recap(id: String): Written<Unit> =
        when (val result = writing({ once.regenerateRecap(id) })) {
            is Written.Done ->
                if (result.value.ok && result.value.status != RecapRegenerateStatus.error) Written.Done(Unit)
                else Written.Refused(null)
            else -> result.map {}
        }

    override suspend fun rename(id: String, name: String) = writing({ once.renameSession(id, RenameRequest(name)) })

    override suspend fun amend(id: String, text: String, steer: Boolean) =
        writing({ once.amendSession(id, AmendmentRequest(text, steer)) }).map { it.steered }

    override suspend fun relaunch(id: String, changes: RelaunchRequest) =
        writing({ slow.relaunchSession(id, changes) }, ::nothingDone)

    override suspend fun replace(id: String, choice: ComposeReplaceRequest) =
        // Any other failure may have come after the old agent was stopped.
        writing({ slow.replaceSessionAgent(id, choice) }, { e -> nothingDone(e).takeIf { e.code == "issue_unresolved" } })
            .map { it.session }

    override suspend fun autopilot(id: String, on: Boolean) =
        writing({ once.setSessionAutopilot(id, AutomationOverride(on)) }) { it.id == id }.map {}

    override suspend fun autoMerge(id: String, on: Boolean) =
        writing({ once.setSessionAutomerge(id, AutomationOverride(on)) }) { it.id == id }.map {}

    override suspend fun merge(id: String, confirmed: MergeConfirmation): Written<MergeStep> =
        written(
            onSignInExpired,
            { slow.mergePullRequest(id, MergePrBody(deleteBranch = true, confirm = confirmed)).map { MergeStep.Merged } },
            // Every other failure may have come after the merge.
            { e -> if (e.code == "merge_enqueued" || e.code == "merge_pending") Written.Done(MergeStep.InProgress) else null },
        )

    override suspend fun close(id: String) = writing({ slow.closePullRequest(id) }).map {}

    override suspend fun archive(id: String, reap: List<String>?) =
        writing({ slow.archiveSession(id, ArchiveSessionRequest(reap)) }, ::nothingDone) { it.ok }.map {}

    override suspend fun clearMerged(ids: List<String>) =
        writing({ slow.clearMergedSessions(ClearMergedRequest(ids)) })

    override suspend fun mergedPreview() = reading { read { api.previewClearMerged() } }

    override suspend fun leftovers(id: String) = reading { read { api.sessionLeftovers(id) } }

    override suspend fun git(id: String): GitState? = reading {
        val response = answer { api.getSessionGit(id) }
        // The error can be read only once, and a 404 of any other kind is a failure as well.
        if (response.code() != 404) read { response }
        else if (response.shepherdError() == NO_FORGE) null
        else throw ServerProblemException(ServerProblem.NotShepherd)
    }

    override suspend fun worktree(id: String) = reading { read { api.getSessionWorktreeStatus(id) } }

    override suspend fun repoConfig(repo: String) = reading { read { api.getRepoConfig(repo) } }

    override suspend fun repos() = reading { read { api.listRepos() } }.repos.filter { !it.hidden }

    override suspend fun mythosAvailable() = reading { read { api.getSettings() } }.mythosAvailable ?: false

    private suspend fun <T> reading(request: suspend () -> T): T =
        try {
            request()
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    private suspend fun <T> writing(
        request: suspend () -> Response<T>,
        onServerError: (Error) -> Written<T>? = { null },
        valid: (T) -> Boolean = { true },
    ): Written<T> = written(onSignInExpired, request, onServerError, valid)

    private fun <T, R : Any> Response<T>.map(value: (T?) -> R): Response<R> =
        errorBody()?.let { Response.error(it, raw()) } ?: Response.success(value(body()))

    /** For the calls whose contract says that a failure leaves the session as it was. */
    private fun nothingDone(error: Error): Written.Refused = Written.Refused(error.code, error.error)

    private companion object {
        const val NO_FORGE = "no forge for this repo"
    }
}
