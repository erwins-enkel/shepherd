package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.actions.PrRead
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrReviewerOptions
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.WorkflowJob
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** What the pull request tab lets the operator do. Merging belongs to the card above it. */
enum class PrStep { Create, Ready, Draft, Close, RequestReview }

/** What the pull request tab knows. */
data class PrPage(
    /** The last known state. Its own state is `none` when there is no pull request yet. */
    val git: GitState? = null,
    val loading: Boolean = false,
    /** The last read failed, so [git] may be old. */
    val failed: Boolean = false,
) {
    /** Certain, never just unknown. */
    val none: Boolean
        get() = !loading && !failed && (git == null || git.state == PrState.none)
}

/** The rules of the pull request tab (`GitPanelRules.swift`). */
object PullRequestRules {
    /** Without one there is no pull request, and the server, asked anyway, may answer with somebody else's. */
    fun hasBranch(session: Session): Boolean = !session.branch.isNullOrEmpty()

    /**
     * [listed] is what the session list says, as on the merge card. [read] is the tab's own read: null until it
     * was answered, and its state counts only while the list has none.
     */
    fun page(session: Session, listed: GitState?, read: PrRead?): PrPage {
        if (!hasBranch(session)) return PrPage()
        val git = listed ?: (read as? PrRead.Read)?.git
        return PrPage(git, loading = git == null && read == null, failed = read == PrRead.Failed)
    }

    fun offered(session: Session, page: PrPage): List<PrStep> {
        val git = page.git ?: return emptyList()
        if (!hasBranch(session)) return emptyList()
        return when (git.state) {
            PrState.none -> if (page.failed) emptyList() else listOf(PrStep.Create)
            PrState.`open` ->
                buildList {
                    if (canRequestReview(git)) add(PrStep.RequestReview)
                    if (onForge(git)) {
                        add(if (git.isDraft == true) PrStep.Ready else PrStep.Draft)
                        add(PrStep.Close)
                    }
                }
            else -> emptyList()
        }
    }

    /** Not a repository that only exists locally (`isPrHost` in `pr-badge.ts`). */
    private fun onForge(git: GitState): Boolean =
        git.kind == ForgeKind.github || git.kind == ForgeKind.gitea || git.kind == ForgeKind.entire

    /** GitHub only. */
    fun canRequestReview(git: GitState): Boolean =
        git.kind == ForgeKind.github && git.state == PrState.`open` && git.number != null

    /** Whether it is a draft is read from [git]: the list of reviewers may be older. */
    fun reviewBlocked(git: GitState, chosen: String?, busy: Boolean): Boolean = busy || chosen == null || git.isDraft == true

    /** Neither the author nor who was asked already. Nobody when the server couldn't list everyone. */
    fun candidates(options: PrReviewerOptions): List<String> =
        if (options.unavailable) emptyList()
        else
            options.logins.filter { login ->
                !login.equals(options.authorLogin, ignoreCase = true) &&
                    options.requestedReviewers.none { it.equals(login, ignoreCase = true) }
            }

    /** The repository's own reviewer if they can be asked, else the first who can. */
    fun preselected(options: PrReviewerOptions): String? {
        val candidates = candidates(options)
        return candidates.firstOrNull { it.equals(options.defaultReviewer, ignoreCase = true) } ?: candidates.firstOrNull()
    }

    fun checks(state: ChecksState): Words =
        words(
            when (state) {
                ChecksState.success -> R.string.gitrail_ci_passing
                ChecksState.pending -> R.string.gitrail_ci_pending
                ChecksState.failure -> R.string.gitrail_ci_failing
                ChecksState.none -> R.string.gitrail_ci_none
                ChecksState.unknown_default_open_api -> R.string.android_unknown
            }
        )

    /** One check. It exists, so without a verdict (skipped, neutral) it isn't "no CI". */
    fun job(state: ChecksState): Words =
        if (state == ChecksState.none) words(R.string.android_pr_check_no_result) else checks(state)

    /** What needs attention first. The server's order changes from read to read. */
    fun jobs(git: GitState): List<WorkflowJob> = git.jobs.orEmpty().sortedWith(compareBy({ rank(it.state) }, { it.name }))

    private fun rank(state: ChecksState): Int =
        when (state) {
            ChecksState.failure -> 0
            ChecksState.pending -> 1
            ChecksState.unknown_default_open_api -> 2
            ChecksState.success -> 3
            ChecksState.none -> 4
        }

    fun review(state: PrReviewState): Words =
        words(
            when (state) {
                PrReviewState.approved -> R.string.prbadge_review_approved
                PrReviewState.changes_requested -> R.string.prbadge_review_changes
                PrReviewState.commented -> R.string.prbadge_review_comment
                PrReviewState.unknown_default_open_api -> R.string.android_unknown
            }
        )
}
