package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.merge.PrStep
import run.shepherd.android.merge.PullRequestRules
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.ReviewerList
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/**
 * The pull request tab of one session (`GitTabView.swift`): reads the state, and opens, closes and changes the
 * pull request. The server announces every new state, so it shows in the session list. Used on the main thread.
 */
class PullRequestPanel(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    /** Null for a session of a connected machine: it can only be looked at. */
    private val current: () -> PrSituation?,
    /** Also for those of connected machines. */
    private val readGit: suspend () -> GitState?,
) {
    /** What the tab last read by itself; null until there was an answer. */
    var read by mutableStateOf<PrRead?>(null)
        private set

    var reading by mutableStateOf(false)
        private set

    private var job: Job? = null

    /** The newest read counts. */
    fun read(session: Session) {
        if (!PullRequestRules.hasBranch(session)) return
        job?.cancel()
        reading = true
        job =
            lane.scope.launch {
                read =
                    try {
                        PrRead.Read(readGit())
                    } catch (_: ServerProblemException) {
                        PrRead.Failed
                    }
                reading = false
            }
    }

    private val git: GitState?
        get() = current()?.let { PullRequestRules.page(it.session, it.git, read).git }

    val offered: List<PrStep>
        get() = current()?.let { PullRequestRules.offered(it.session, PullRequestRules.page(it.session, it.git, read)) }.orEmpty()

    /** Nothing is on its way, and the list is current. */
    val free: Boolean
        get() = !lane.busy && current()?.writable == true

    private fun can(step: PrStep): Boolean = free && step in offered

    fun create() =
        send(PrStep.Create, { server.openPr(id) }, { failed(if (it.code == NO_DRAFTS) noDrafts else Words.Plain(it.reason)) }) {
            lane.done(words(R.string.android_pr_created))
        }

    fun setDraft(draft: Boolean) =
        send(
            if (draft) PrStep.Draft else PrStep.Ready,
            { server.setDraft(id, draft) },
            {
                when (it.code) {
                    "draft_awaiting_signoff" -> words(R.string.prbadge_ready_needs_signoff)
                    NO_DRAFTS -> noDrafts
                    else -> words(R.string.prbadge_draft_toggle_failed, it.reason)
                }
            },
        ) {
            lane.done(words(if (draft) R.string.prbadge_marked_draft else R.string.prbadge_marked_ready))
        }

    /** The pull request the sheet asks about. */
    var closing by mutableStateOf<Long?>(null)
        private set

    fun askToClose() {
        if (!can(PrStep.Close)) return
        closing = git?.number
        lane.open(ActionSheet.ClosePr)
    }

    val canClose: Boolean
        get() = can(PrStep.Close) && git?.number == closing

    fun close() {
        if (!canClose) return
        send(PrStep.Close, { server.close(id) }, { failed(Words.Plain(it.reason)) }) {
            lane.sheet = null
            lane.done(words(R.string.android_pr_closed))
        }
    }

    /** Null while they are read, and when that failed. */
    var reviewers by mutableStateOf<ReviewerList?>(null)
        private set

    var reviewersFailed by mutableStateOf(false)
        private set

    var reviewer by mutableStateOf<String?>(null)
        private set

    private var listing: Job? = null

    fun askForReview() {
        if (!can(PrStep.RequestReview)) return
        lane.open(ActionSheet.RequestReview)
        readReviewers()
    }

    fun readReviewers() {
        listing?.cancel()
        reviewers = null
        reviewersFailed = false
        reviewer = null
        listing =
            lane.scope.launch {
                try {
                    val list = server.reviewers(id)
                    reviewer = (list as? ReviewerList.Listed)?.let { PullRequestRules.preselected(it.options) }
                    reviewers = list
                } catch (_: ServerProblemException) {
                    reviewersFailed = true
                }
            }
    }

    fun pick(login: String) {
        if (!lane.busy) reviewer = login
    }

    /** The list belongs to one pull request. */
    val canRequest: Boolean
        get() {
            val git = git ?: return false
            val listed = (reviewers as? ReviewerList.Listed)?.options ?: return false
            return can(PrStep.RequestReview) &&
                listed.prNumber == git.number &&
                !PullRequestRules.reviewBlocked(git, reviewer, lane.busy)
        }

    /** Whether the sheet has to say that a draft gets no reviewer. */
    val draft: Boolean
        get() = git?.isDraft == true

    fun requestReview() {
        if (!canRequest) return
        val login = reviewer ?: return
        val number = git?.number ?: return
        send(PrStep.RequestReview, { server.requestReview(id, number, login) }, { words(reviewRefusal(it.code)) }) {
            lane.sheet = null
            lane.done(words(R.string.prreview_success, login))
        }
    }

    /** [done] runs only when the server confirmed it. Otherwise the pull request is read again. */
    private fun send(
        step: PrStep,
        request: suspend () -> Written<Unit>,
        refused: (Written.Refused) -> Words,
        done: () -> Unit,
    ) {
        if (!can(step)) return
        val session = current()?.session ?: return
        lane.run { if (lane.take(request(), refused = refused) != null) done() else read(session) }
    }

    private fun failed(reason: Words) = words(R.string.native_detail_action_failed, reason)

    private val noDrafts = words(R.string.prbadge_drafts_need_approvals_gate)

    companion object {
        private const val NO_DRAFTS = "drafts_unsupported"

        /** As in the web app (`PrReviewRequestPopover.svelte`). */
        fun reviewRefusal(code: String?): Int =
            when (code) {
                "review_request_forbidden" -> R.string.prreview_error_forbidden
                "review_request_invalid_reviewer" -> R.string.prreview_error_invalid_reviewer
                "review_request_stale" -> R.string.prreview_error_stale
                "review_request_draft" -> R.string.prreview_draft
                "review_request_invalid" -> R.string.prreview_error_invalid
                "review_request_unsupported" -> R.string.prreview_error_unsupported
                else -> R.string.prreview_error_failed
            }
    }
}
