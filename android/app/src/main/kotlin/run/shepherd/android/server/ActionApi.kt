package run.shepherd.android.server

import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import okhttp3.ResponseBody.Companion.toResponseBody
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
import run.shepherd.android.api.models.DismissReviewFeedbackRequest
import run.shepherd.android.api.models.Error
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.ManualStepToggle
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.MergePrBody
import run.shepherd.android.api.models.OpenPrBody
import run.shepherd.android.api.models.PrReviewTrigger
import run.shepherd.android.api.models.PrReviewerOptions
import run.shepherd.android.api.models.ReadyRequest
import run.shepherd.android.api.models.RecapRegenerateStatus
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.RelaunchResult
import run.shepherd.android.api.models.RenameRequest
import run.shepherd.android.api.models.RenameResult
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RestartSessionCiJobRequest
import run.shepherd.android.api.models.ResumeRequest
import run.shepherd.android.api.models.ReviewCodeError
import run.shepherd.android.api.models.ReviewFeedbackSendResult
import run.shepherd.android.api.models.ReviewRequestBody
import run.shepherd.android.api.models.SendReviewFeedbackRequest
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionMoveRequest
import run.shepherd.android.api.models.SessionMoveResponse
import run.shepherd.android.api.models.ShelveRequest
import run.shepherd.android.api.models.SignoffProtectedPathsRequest
import run.shepherd.android.api.models.SteerLogEntry
import run.shepherd.android.api.models.WorktreeStatus
import run.shepherd.android.client.ShepherdJson

sealed interface MergeStep {
    data object Merged : MergeStep

    /** The forge took the merge and hasn't finished it. */
    data object InProgress : MergeStep

    /** It failed with [reason], in the forge's own words. That may have been after the merge. */
    data class Unclear(val reason: String) : MergeStep
}

/** Who may be asked for a review. */
sealed interface ReviewerList {
    data class Listed(val options: PrReviewerOptions) : ReviewerList

    /** Nobody can be asked, for the reason behind the server's [code]. */
    data class Refused(val code: String) : ReviewerList
}

/** The code of a sign-off for a head that isn't the pull request's any more. */
const val HEAD_MOVED = "head_moved"

/** What the session actions ask of the server. The reads throw [ServerProblemException]. */
interface ActionServer {
    suspend fun stop(id: String): Written<Unit>

    suspend fun resume(id: String): Written<Unit>

    suspend fun ready(id: String, ready: Boolean): Written<Unit>

    /** The server tells every client, this one too. */
    suspend fun shelve(id: String, shelved: Boolean): Written<Unit>

    suspend fun recap(id: String): Written<Unit>

    suspend fun rename(id: String, name: String): Written<RenameResult>

    /** Whether the amendment reached the agent. */
    suspend fun amend(id: String, text: String, steer: Boolean): Written<Boolean>

    suspend fun relaunch(id: String, changes: RelaunchRequest): Written<RelaunchResult>

    suspend fun replace(id: String, choice: ComposeReplaceRequest): Written<Session>

    /** Goes on with the session's work on another machine. After a refusal it is still where it was. */
    suspend fun move(id: String, choice: SessionMoveRequest): Written<SessionMoveResponse>

    suspend fun autopilot(id: String, on: Boolean): Written<Unit>

    suspend fun autoMerge(id: String, on: Boolean): Written<Unit>

    /** Merges exactly the pull request that was [confirmed]. Without a [method] the server picks one. */
    suspend fun merge(
        id: String,
        confirmed: MergeConfirmation,
        method: MergeMethod? = null,
        deleteBranch: Boolean = true,
    ): Written<MergeStep>

    /** Asks for a critic's review. Only [PrReviewTrigger.started] says that there will be one. */
    suspend fun review(id: String): Written<PrReviewTrigger>

    /** Passes review comments on to the agent. The code of a refusal is the server's `reason`. */
    suspend fun sendComments(id: String, comments: List<String>): Written<Unit>

    suspend fun dismissComments(id: String, comments: List<String>): Written<Unit>

    /** Lets the server merge [head] although it changes protected files. */
    suspend fun signOff(id: String, head: String): Written<Unit>

    suspend fun acknowledgeSteps(id: String): Written<Unit>

    /** Cancels the run of [job] and starts it again. Whether that works shows later. */
    suspend fun restartCi(id: String, job: String): Written<Unit>

    suspend fun tickStep(id: String, step: String, done: Boolean): Written<Unit>

    suspend fun hideArtifacts(id: String): Written<Unit>

    /** Opens a pull request for the session's branch. The server writes its title and text. */
    suspend fun openPr(id: String): Written<Unit>

    suspend fun setDraft(id: String, draft: Boolean): Written<Unit>

    suspend fun close(id: String): Written<Unit>

    suspend fun reviewers(id: String): ReviewerList

    /** Asks [reviewer] to review pull request [number]. */
    suspend fun requestReview(id: String, number: Long, reviewer: String): Written<Unit>

    /** Ends the session and the processes with these keys. */
    suspend fun archive(id: String, reap: List<String>?): Written<Unit>

    suspend fun clearMerged(ids: List<String>): Written<ClearMergedResult>

    suspend fun mergedPreview(): ClearMergedPreview

    suspend fun leftovers(id: String): ComposeLeftovers

    /** Null when the repository has no forge, and so no pull requests. */
    suspend fun git(id: String): GitState?

    suspend fun worktree(id: String): WorktreeStatus

    /** What Shepherd asked the agent, the oldest first. */
    suspend fun steerLog(id: String): List<SteerLogEntry>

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
    /** The connected machine the sessions run on, whose clients the three are; null is the server itself. */
    private val host: String? = null,
    private val onSignInExpired: () -> Unit,
) : ActionServer {
    override suspend fun stop(id: String) = writing({ once.interruptSession(id) }) { it.ok }.map {}

    override suspend fun resume(id: String) = writing({ slow.resumeSession(id, ResumeRequest(force = true)) }).map {}

    override suspend fun ready(id: String, ready: Boolean) =
        writing({ once.setSessionReady(id, ReadyRequest(ready)) }) { it.ok }.map {}

    override suspend fun shelve(id: String, shelved: Boolean) =
        writing({ once.setSessionShelved(id, ShelveRequest(shelved)) }) { it.ok }.map {}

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

    override suspend fun move(id: String, choice: SessionMoveRequest) =
        writing(
            { slow.moveSession(id, choice) },
            // Any other failure may have come after the other machine started it.
            { e -> nothingDone(e).takeIf { e.code in NOT_MOVED || e.placement != null } },
        ) {
            it.held == true || it.session != null
        }

    override suspend fun autopilot(id: String, on: Boolean) =
        writing({ once.setSessionAutopilot(id, AutomationOverride(on)) }) { it.id == id }.map {}

    override suspend fun autoMerge(id: String, on: Boolean) =
        writing({ once.setSessionAutomerge(id, AutomationOverride(on)) }) { it.id == id }.map {}

    override suspend fun merge(
        id: String,
        confirmed: MergeConfirmation,
        method: MergeMethod?,
        deleteBranch: Boolean,
    ): Written<MergeStep> =
        written(
            onSignInExpired,
            { slow.mergePullRequest(id, MergePrBody(method, deleteBranch, confirmed)).map { MergeStep.Merged } },
            passedOn { e ->
                Written.Done(
                    if (e.code == "merge_enqueued" || e.code == "merge_pending") MergeStep.InProgress
                    else MergeStep.Unclear(e.error)
                )
            },
        )

    override suspend fun review(id: String) =
        writing({ once.reviewPr(id) }, ::nothingDone) { it.ok }.map { it.status }

    override suspend fun sendComments(id: String, comments: List<String>): Written<Unit> {
        val result = writing({ once.sendReviewFeedback(id, SendReviewFeedbackRequest(comments)).readingRefusal() })
        return when {
            result !is Written.Done -> result.map {}
            result.value.sent -> Written.Done(Unit)
            else -> Written.Refused(result.value.reason?.value)
        }
    }

    /** A refusal to send has a body of its own instead of an error. */
    private fun Response<ReviewFeedbackSendResult>.readingRefusal(): Response<ReviewFeedbackSendResult> {
        if (code() != 409) return this
        val body = errorBody()?.string().orEmpty()
        return try {
            Response.success(ShepherdJson.decodeFromString<ReviewFeedbackSendResult>(body))
        } catch (_: SerializationException) {
            Response.error(body.toResponseBody(), raw())
        }
    }

    override suspend fun dismissComments(id: String, comments: List<String>) =
        writing({ once.dismissReviewFeedback(id, DismissReviewFeedbackRequest(comments)) }) { it.ok }.map {}

    override suspend fun signOff(id: String, head: String): Written<Unit> {
        val result = writing({ once.signoffProtectedPaths(id, SignoffProtectedPathsRequest(head)) }) { it.ok }
        // The server has no code for it.
        return if (result is Written.Refused && result.reason == OTHER_HEAD) result.copy(code = HEAD_MOVED)
        else result.map {}
    }

    override suspend fun acknowledgeSteps(id: String) = writing({ once.ackManualSteps(id) }) { it.ok }.map {}

    override suspend fun restartCi(id: String, job: String) =
        writing({ once.restartSessionCiJob(id, RestartSessionCiJobRequest(job)) }) { it.ok }.map {}

    override suspend fun tickStep(id: String, step: String, done: Boolean) =
        writing({ once.setManualStepDone(id, step, ManualStepToggle(done)) }) { it.sessionId == id }.map {}

    override suspend fun hideArtifacts(id: String) = writing({ once.hideSessionArtifacts(id) }) { it.id == id }.map {}

    override suspend fun openPr(id: String) = writing({ slow.openPullRequest(id, OpenPrBody()) }).map {}

    override suspend fun setDraft(id: String, draft: Boolean) =
        writing({ if (draft) slow.setPullRequestDraft(id) else slow.setPullRequestReady(id) }).map {}

    override suspend fun close(id: String) = writing({ slow.closePullRequest(id) }).map {}

    override suspend fun reviewers(id: String): ReviewerList = reading {
        val response = answer { api.getPullRequestReviewers(id) }.readingCode()
        val code = if (response.isSuccessful || response.code() == 401) null else response.refusal()?.code
        // Any other code is about the way to a connected machine.
        if (code?.startsWith("review_request_") == true) ReviewerList.Refused(code) else ReviewerList.Listed(read { response })
    }

    override suspend fun requestReview(id: String, number: Long, reviewer: String) =
        writing(
                { slow.requestPullRequestReview(id, ReviewRequestBody(number, reviewer)).readingCode() },
                // Asking somebody twice does nothing, so that it failed is all there is to say.
                { e -> nothingDone(e).takeIf { e.code == REVIEW_FAILED } },
            ) {
                it.ok
            }
            .map {}

    /** A refusal about a review has a code and often nothing else. */
    private fun <T> Response<T>.readingCode(): Response<T> {
        if (isSuccessful) return this
        val body = errorBody()?.string().orEmpty()
        val known =
            try {
                val refusal = ShepherdJson.decodeFromString<ReviewCodeError>(body)
                // With an `error` it is readable as it is, and may say more about a connected machine.
                if (refusal.error != null) body else ShepherdJson.encodeToString(Error(refusal.code, refusal.code))
            } catch (_: SerializationException) {
                body
            }
        return Response.error(known.toResponseBody(), raw())
    }

    override suspend fun archive(id: String, reap: List<String>?) =
        writing({ slow.archiveSession(id, ArchiveSessionRequest(reap)) }, ::nothingDone) { it.ok }.map {}

    override suspend fun clearMerged(ids: List<String>) =
        writing({ slow.clearMergedSessions(ClearMergedRequest(ids)) })

    override suspend fun mergedPreview() = reading { read { api.previewClearMerged() } }

    override suspend fun leftovers(id: String) = reading { read { api.sessionLeftovers(id) } }

    override suspend fun git(id: String): GitState? = reading { api.readGit(id) }

    override suspend fun worktree(id: String) = reading { read { api.getSessionWorktreeStatus(id) } }

    override suspend fun steerLog(id: String) = reading { read { api.getSessionSteerLog(id) } }

    override suspend fun repoConfig(repo: String) = reading { read { api.getRepoConfig(repo) } }

    override suspend fun repos() = reading { read { api.listRepos(host) } }.repos.filter { !it.hidden }

    override suspend fun mythosAvailable() = reading { read { api.getSettings(host) } }.mythosAvailable ?: false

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
    ): Written<T> = written(onSignInExpired, request, passedOn(onServerError), valid)

    private fun <T, R : Any> Response<T>.map(value: (T?) -> R): Response<R> =
        errorBody()?.let { Response.error(it, raw()) } ?: Response.success(value(body()))

    /** For the calls whose contract says that a failure leaves the session as it was. */
    private fun nothingDone(error: Refusal): Written.Refused = Written.Refused(error.code, error.error, error.placement)

    private companion object {
        const val REVIEW_FAILED = "review_request_failed"
        const val OTHER_HEAD = "headSha is not the PR's current head"

        /** The codes of a move that ended before the other machine was asked. */
        val NOT_MOVED = setOf("handoff_push_failed", "handoff_commit_failed", "issue_unresolved")
    }
}
