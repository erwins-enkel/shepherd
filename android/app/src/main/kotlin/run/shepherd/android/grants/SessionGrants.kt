package run.shepherd.android.grants

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GhGrant
import run.shepherd.android.api.models.GhPermissionRequest
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SharedRepoGrant
import run.shepherd.android.api.models.SharedRepoRequest
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** What one session asks for right now. */
data class GrantSituation(
    val session: Session,
    val permission: GhPermissionRequest?,
    val repository: SharedRepoRequest?,
    /** The critic stopped at a limit. A stalled plan is the plan's own matter. */
    val hold: BlockReason?,
    /** What is shown is current, and the session can be reached. */
    val writable: Boolean,
) {
    companion object {
        /** Null when the session isn't listed (any more). */
        fun of(feed: FeedState, id: String): GrantSituation? {
            val session = feed.session(id) ?: return null
            val herd = feed.herdOf(id)
            return GrantSituation(
                session,
                herd.ghRequests?.get(id),
                herd.repoRequests?.get(id),
                herd.blocks[id]?.takeIf { HerdPartition.quotaKind(it) != null },
                writable = feed.live && feed.machineOf(id)?.disconnected != true,
            )
        }
    }
}

/** The answers to a request for another repository. [Always] also adds it to the project's shared repositories. */
enum class RepoAnswer { Session, Always, Deny }

/** What the grants of one session ask of the server. */
interface GrantServer {
    suspend fun answerGhRequest(id: String, granted: Boolean): Written<Unit>

    suspend fun answerRepoRequest(id: String, request: SharedRepoRequest, answer: RepoAnswer): Written<Unit>

    suspend fun revokeGhGrant(id: String, permission: String): Written<Unit>

    suspend fun revokeRepoGrant(id: String, repo: String, access: RepoAccess): Written<Unit>

    /** Starts the review again, or only lifts the hold. */
    suspend fun resolveQuota(id: String, resume: Boolean): Written<PlanQuotaStatus>
}

/** The repository a GitHub permission applies to. */
sealed interface GrantRepo {
    data object Loading : GrantRepo

    /** `owner/name`, as the server says. */
    data class Named(val slug: String) : GrantRepo

    /** Its name isn't known; this is where its checkout is. */
    data class Checkout(val path: String) : GrantRepo
}

/** How the last action went. [about] is the request it belongs to: one that took its place doesn't inherit it. */
data class GrantNotice(val about: About, val feedback: Feedback) {
    sealed interface About {
        data class Request(val id: String) : About

        /** The session itself: a hold, or a request that is gone. */
        data object Session : About

        data object Revoking : About
    }
}

/**
 * What one session asks the operator for and what it was granted (`IOSGhGrants.swift`, `gh-grant.ts`). One
 * action at a time. It outlives the screen. Used on the main thread, so a second tap comes too late.
 */
class SessionGrants(
    private val id: String,
    private val server: GrantServer,
    /** Every repository the server knows. @throws ServerProblemException */
    private val repos: suspend () -> List<Repo>,
    private val current: () -> GrantSituation?,
    /** Reads the list again, so that it shows what the server says. */
    private val refresh: () -> Unit,
    private val scope: CoroutineScope,
) {
    enum class Action { Grant, Always, Deny, Revoke, Resume, Dismiss }

    /** What is being sent. */
    var busy by mutableStateOf<Action?>(null)
        private set

    private var said by mutableStateOf<GrantNotice?>(null)

    /** The server took the answer to these. They go before the list says so. */
    private var answered by mutableStateOf<Set<String>>(emptySet())
    /** For as long as the server needs to notice. A hold that is still there then shows again. */
    private var lifted by mutableStateOf<BlockReason?>(null)

    /** What the permission applies to. Nothing is granted while this is [GrantRepo.Loading]. */
    var repo by mutableStateOf<GrantRepo>(GrantRepo.Loading)
        private set

    fun permission(now: GrantSituation): GhPermissionRequest? = now.permission?.takeIf { it.id !in answered }

    fun repository(now: GrantSituation): SharedRepoRequest? = now.repository?.takeIf { it.id !in answered }

    fun hold(now: GrantSituation): BlockReason? = now.hold?.takeIf { it != lifted }

    /** What to say beside the requests. */
    fun notice(now: GrantSituation): Feedback? = said?.takeIf { it.shows(now) }?.feedback

    /** What to say beside the grants. */
    val revokeNotice: Feedback?
        get() = said?.takeIf { it.about == GrantNotice.About.Revoking }?.feedback

    private fun GrantNotice.shows(now: GrantSituation) =
        when (about) {
            is GrantNotice.About.Request -> about.id == now.permission?.id || about.id == now.repository?.id
            GrantNotice.About.Session -> true
            GrantNotice.About.Revoking -> false
        }

    /** Finds out which repository the session works in. */
    suspend fun nameRepo(session: Session) {
        val path = session.repoPath
        val slug =
            if (session.host != null) session.remoteSlug
            else
                try {
                    repos().firstOrNull { it.path == path || it.realPath == path }?.remoteSlug
                } catch (_: ServerProblemException) {
                    // The path says it as exactly, only less readably.
                    null
                }
        repo = if (slug.isNullOrEmpty()) GrantRepo.Checkout(path) else GrantRepo.Named(slug)
    }

    fun canGrant(now: GrantSituation, request: GhPermissionRequest): Boolean =
        canAct(now) && repo != GrantRepo.Loading && known(request)

    fun canGrant(now: GrantSituation, request: SharedRepoRequest): Boolean = canAct(now) && known(request)

    fun canAct(now: GrantSituation): Boolean = now.writable && busy == null

    /** Answers exactly [request]: one that replaced it needs a tap of its own. */
    fun answer(request: GhPermissionRequest, granted: Boolean) {
        val now = current() ?: return
        if (permission(now)?.id != request.id || !if (granted) canGrant(now, request) else canAct(now)) return
        val about = GrantNotice.About.Request(request.id)
        run(if (granted) Action.Grant else Action.Deny, about, { server.answerGhRequest(id, granted) }, { serverText(it, R.string.gh_grant_answer_failed) }) {
            answered += request.id
        }
    }

    fun answer(request: SharedRepoRequest, answer: RepoAnswer) {
        val now = current() ?: return
        if (repository(now)?.id != request.id || !if (answer != RepoAnswer.Deny) canGrant(now, request) else canAct(now)) return
        if (answer == RepoAnswer.Always && !takesAlways(request)) return
        val action =
            when (answer) {
                RepoAnswer.Session -> Action.Grant
                RepoAnswer.Always -> Action.Always
                RepoAnswer.Deny -> Action.Deny
            }
        run(
            action,
            GrantNotice.About.Request(request.id),
            { server.answerRepoRequest(id, request, answer) },
            {
                when (it.code) {
                    "stale-request" -> words(R.string.shared_repo_request_stale)
                    "resume-needed" -> words(R.string.shared_repo_request_resume)
                    else -> serverText(it, R.string.gh_grant_answer_failed)
                }
            },
            // The request it was about is gone, so it shows beside whatever is asked now.
            aboutRefusal = { if (it.code == "stale-request") GrantNotice.About.Session else null },
        ) {
            answered += request.id
        }
    }

    fun revoke(grant: GhGrant) {
        if (current()?.let(::canAct) != true || grant.permission == GhGrant.Permission.unknown_default_open_api) return
        run(Action.Revoke, GrantNotice.About.Revoking, { server.revokeGhGrant(id, grant.permission.value) }, { serverText(it, R.string.gh_grant_revoke_failed) }) {}
    }

    fun revoke(grant: SharedRepoGrant) {
        val access = grant.access ?: RepoAccess.read
        if (current()?.let(::canAct) != true || access == RepoAccess.unknown_default_open_api) return
        run(Action.Revoke, GrantNotice.About.Revoking, { server.revokeRepoGrant(id, grant.repo, access) }, { serverText(it, R.string.shared_repo_revoke_failed) }) {}
    }

    /** Ends the hold that is on the screen: with a new review, or without one. */
    fun resolve(hold: BlockReason, resume: Boolean) {
        val now = current() ?: return
        if (!canAct(now) || hold(now) != hold) return
        run(
            if (resume) Action.Resume else Action.Dismiss,
            GrantNotice.About.Session,
            { server.resolveQuota(id, resume) },
            { serverText(it, R.string.android_quota_failed) },
        ) { status ->
            val (text, tone) = outcome(status)
            said = GrantNotice(GrantNotice.About.Session, Feedback(words(text), tone))
            if (tone != Feedback.Tone.Done) return@run refresh()
            lifted = hold
            scope.launch {
                delay(LIFTED_MS)
                lifted = null
            }
        }
    }

    private fun outcome(status: PlanQuotaStatus): Pair<Int, Feedback.Tone> =
        when (status) {
            PlanQuotaStatus.started,
            PlanQuotaStatus.resumed -> R.string.android_quota_started to Feedback.Tone.Done
            PlanQuotaStatus.dismissed -> R.string.android_quota_dismissed to Feedback.Tone.Done
            PlanQuotaStatus.prMinusMerged -> R.string.android_quota_merged to Feedback.Tone.Done
            PlanQuotaStatus.prMinusClosed -> R.string.android_quota_closed to Feedback.Tone.Done
            PlanQuotaStatus.notMinusStalled -> R.string.android_quota_over to Feedback.Tone.Done
            PlanQuotaStatus.skipped -> R.string.gitrail_review_skipped to Feedback.Tone.Warning
            PlanQuotaStatus.error -> R.string.gitrail_review_failed to Feedback.Tone.Failed
            PlanQuotaStatus.unreachable,
            PlanQuotaStatus.unknown_default_open_api -> R.string.android_quota_failed to Feedback.Tone.Failed
        }

    fun clearNotice() {
        said = null
    }

    private fun <T> run(
        action: Action,
        about: GrantNotice.About,
        request: suspend () -> Written<T>,
        refused: (Written.Refused) -> Words,
        aboutRefusal: (Written.Refused) -> GrantNotice.About? = { null },
        done: (T) -> Unit,
    ) {
        busy = action
        said = null
        scope.launch {
            val result =
                try {
                    request()
                } finally {
                    busy = null
                }
            fun say(text: Words, tone: Feedback.Tone, at: GrantNotice.About = about) {
                said = GrantNotice(at, Feedback(text, tone))
                refresh()
            }
            when (result) {
                is Written.Done -> done(result.value)
                is Written.Refused -> say(refused(result), Feedback.Tone.Failed, aboutRefusal(result) ?: about)
                Written.Offline -> say(words(R.string.native_actions_failed, words(R.string.native_error_offline)), Feedback.Tone.Failed)
                Written.Lost -> say(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning)
            }
        }
    }

    private fun serverText(refused: Written.Refused, otherwise: Int): Words =
        if (refused.reason.isEmpty()) words(otherwise) else Words.Plain(refused.reason)

    companion object {
        private const val LIFTED_MS = 15_000L

        /** An app that can't say what it grants doesn't grant it. */
        fun known(request: GhPermissionRequest): Boolean =
            request.permission != GhPermissionRequest.Permission.unknown_default_open_api

        fun known(request: SharedRepoRequest): Boolean = request.access != RepoAccess.unknown_default_open_api

        /** The project's list holds only repositories to read. */
        fun takesAlways(request: SharedRepoRequest): Boolean = (request.access ?: RepoAccess.read) == RepoAccess.read
    }
}

/** The grants of one server's sessions. */
class ServerGrants(
    private val server: (host: String?) -> GrantServer,
    private val repos: suspend () -> List<Repo>,
    private val feed: () -> FeedState,
    private val refresh: () -> Unit,
    /** On the main thread. */
    private val scope: CoroutineScope,
) {
    private val sessions = mutableMapOf<Pair<String, String?>, SessionGrants>()

    /** [host]: the machine a mirrored session runs on. */
    fun of(session: String, host: String?): SessionGrants =
        sessions.getOrPut(session to host) {
            SessionGrants(session, server(host), repos, { GrantSituation.of(feed(), session) }, refresh, scope)
        }
}
