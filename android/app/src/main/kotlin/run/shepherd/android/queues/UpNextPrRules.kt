package run.shepherd.android.queues

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DependabotCommandBody.Command
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.api.models.UpNextPrBlockReason
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

data class UpNextPrGroup(val band: UpNextPrBand, val prs: List<UpNextPr>)

/** What a merge train would land: [prs] of one repository. [otherRepoCount] more are ready in others. */
data class TrainPlan(val repoPath: String, val repoLabel: String, val prs: List<UpNextPr>, val otherRepoCount: Int)

/** A short state. A light carries a dot before its text. */
data class StatusToken(val text: Words, val tint: Tint, val dot: Boolean = false)

/**
 * The open pull requests that wait for the operator (`UpNextPrs.swift`). The server alone says what group one
 * belongs to and what to do about it.
 */
object UpNextPrRules {
    /**
     * Those this version can place. A value it doesn't know otherwise only costs what it says: an unknown
     * action is none, an unknown reason isn't given.
     */
    fun known(snapshot: UpNextCachedSnapshot?): List<UpNextPr> =
        snapshot?.pullRequests.orEmpty().filter { it.band in bands }.map(::readable)

    fun readable(pr: UpNextPr): UpNextPr =
        pr.copy(
            action = pr.action.takeIf { it != UpNextPrAction.unknown_default_open_api },
            blockReason = pr.blockReason.takeIf { it != UpNextPrBlockReason.unknown_default_open_api },
            checks = if (pr.checks == ChecksState.unknown_default_open_api) ChecksState.none else pr.checks,
        )

    private val bands = UpNextPrBand.entries - UpNextPrBand.unknown_default_open_api

    fun key(pr: UpNextPr): String = UpNextRules.key(pr.repoPath, pr.number)

    /** The groups keep their order; the sort applies within one. */
    fun groups(prs: List<UpNextPr>, sort: UpNextSort, repos: Set<String> = emptySet()): List<UpNextPrGroup> {
        val shown = prs.filter { repos.isEmpty() || it.repoPath in repos }
        // Equal ones keep the server's order.
        val sorted = shown.sortedWith(sort.comparator(UpNextPr::createdAt, UpNextPr::title))
        return bands.map { band -> UpNextPrGroup(band, sorted.filter { it.band == band }) }.filter { it.prs.isNotEmpty() }
    }

    /** Those that can be merged right now. */
    fun readyCount(prs: List<UpNextPr>): Int = prs.count { it.band == UpNextPrBand.ready && it.action == UpNextPrAction.merge }

    fun title(band: UpNextPrBand): Words =
        words(
            when (band) {
                UpNextPrBand.ready -> R.string.native_ios_upnext_pr_band_ready
                UpNextPrBand.review -> R.string.native_ios_upnext_pr_band_review
                UpNextPrBand.blocked -> R.string.native_ios_upnext_pr_band_blocked
                UpNextPrBand.dependabot -> R.string.native_ios_upnext_pr_band_dependabot
                UpNextPrBand.unknown_default_open_api -> R.string.android_unknown
            }
        )

    fun ci(pr: UpNextPr): StatusToken =
        when (pr.checks) {
            ChecksState.success -> StatusToken(words(R.string.native_ios_upnext_pr_ci_green), Tint.Green, dot = true)
            ChecksState.failure -> StatusToken(words(R.string.native_ios_upnext_pr_ci_red), Tint.Red, dot = true)
            ChecksState.pending -> StatusToken(words(R.string.native_ios_upnext_pr_ci_running), Tint.Amber, dot = true)
            ChecksState.none,
            ChecksState.unknown_default_open_api ->
                StatusToken(words(R.string.native_ios_upnext_pr_ci_none), Tint.Muted, dot = true)
        }

    private val conflict = StatusToken(words(R.string.native_ios_upnext_pr_status_conflict), Tint.Red)
    private val behind = StatusToken(words(R.string.native_ios_upnext_pr_status_behind), Tint.Amber)
    private val approval = StatusToken(words(R.string.native_ios_upnext_pr_status_approval), Tint.Amber)

    /** What blocks it, then how its checks stand. */
    fun status(pr: UpNextPr): List<StatusToken> =
        listOfNotNull(
            when (pr.blockReason) {
                UpNextPrBlockReason.conflict -> conflict
                UpNextPrBlockReason.behind -> behind
                UpNextPrBlockReason.workflow_approval -> approval
                else -> approval.takeIf { pr.awaitingWorkflowApproval == true }
            },
            ci(pr),
        )

    fun mergeability(pr: UpNextPr): StatusToken =
        when {
            pr.blockReason == UpNextPrBlockReason.conflict -> conflict
            pr.blockReason == UpNextPrBlockReason.behind -> behind
            pr.mergeable == true -> StatusToken(words(R.string.native_ios_upnext_pr_mergeable_yes), Tint.Green)
            pr.mergeable == false -> conflict
            else -> StatusToken(words(R.string.mergeconfirm_value_unknown), Tint.Muted)
        }

    fun review(pr: UpNextPr): Words {
        val review = pr.latestReview ?: return words(R.string.native_ios_upnext_pr_review_none)
        return words(
            when (review.state) {
                PrReviewState.approved -> R.string.native_ios_upnext_pr_review_approved
                PrReviewState.changes_requested -> R.string.native_ios_upnext_pr_review_changes
                else -> R.string.native_ios_upnext_pr_review_comment
            },
            "@${review.author}",
        )
    }

    /** "main · Squash"; null when the server sent neither. */
    fun target(pr: UpNextPr): String? =
        listOfNotNull(pr.baseRefName, pr.mergeMethod?.value?.replaceFirstChar(Char::uppercase))
            .joinToString(" · ")
            .ifEmpty { null }

    /** How it can be merged. Empty where there is nothing to choose: only the default is allowed, or the server doesn't say. */
    fun methods(pr: UpNextPr): List<MergeMethod> =
        pr.allowedMergeMethods.orEmpty().let { allowed ->
            if (allowed.all { it == pr.mergeMethod || it == MergeMethod.unknown_default_open_api }) emptyList()
            else allowed - MergeMethod.unknown_default_open_api
        }

    /** The method the repository is set to, where [picked] is another one. */
    fun replacedMethod(pr: UpNextPr, picked: MergeMethod?): MergeMethod? =
        pr.mergeMethod?.takeIf { picked != null && picked != it }

    /** The issue beside the pull request on its forge. */
    fun closesUrl(pr: UpNextPr): String? {
        val number = pr.closesIssue ?: return null
        val at = pr.url.lastIndexOf("/pull/")
        return if (at < 0) null else "${pr.url.take(at)}/issues/$number"
    }

    /**
     * What can be done about it, the server's own recommendation first. A fix is offered only where the server
     * recommends it: it refuses any other.
     */
    fun actions(pr: UpNextPr): List<UpNextPrAction> {
        val offered =
            listOfNotNull(
                UpNextPrAction.fix.takeIf { pr.action == it },
                UpNextPrAction.review,
                UpNextPrAction.merge,
                UpNextPrAction.dependabot_rebase.takeIf { pr.kind == PrKind.dependabot },
                UpNextPrAction.approve_on_forge.takeIf {
                    pr.awaitingWorkflowApproval == true || pr.blockReason == UpNextPrBlockReason.workflow_approval
                },
            )
        return offered.sortedByDescending { it == pr.action }
    }

    fun label(action: UpNextPrAction): Words =
        words(
            when (action) {
                UpNextPrAction.fix -> R.string.native_ios_upnext_pr_action_fix
                UpNextPrAction.merge -> R.string.native_ios_upnext_pr_action_merge
                UpNextPrAction.review -> R.string.native_ios_upnext_pr_action_review
                UpNextPrAction.dependabot_rebase -> R.string.native_ios_upnext_pr_action_rebase
                UpNextPrAction.approve_on_forge -> R.string.native_ios_upnext_pr_action_approve
                UpNextPrAction.unknown_default_open_api -> R.string.android_unknown
            }
        )

    /** Why it can't be merged now; null when it can. Only where the server recommends the merge is it free. */
    fun mergeLock(pr: UpNextPr): Words? {
        val base = pr.baseRefName ?: "main"
        return when {
            pr.blockReason == UpNextPrBlockReason.conflict -> words(R.string.native_ios_upnext_pr_lock_conflict, base)
            pr.blockReason == UpNextPrBlockReason.behind -> words(R.string.native_ios_upnext_pr_lock_behind, base)
            pr.blockReason == UpNextPrBlockReason.ci_failed || pr.checks == ChecksState.failure ->
                words(R.string.native_ios_upnext_pr_lock_ci)
            pr.blockReason == UpNextPrBlockReason.workflow_approval -> words(R.string.native_ios_upnext_pr_lock_approval)
            pr.checks == ChecksState.pending -> words(R.string.native_ios_upnext_pr_lock_running)
            pr.action == UpNextPrAction.merge -> null
            pr.action == UpNextPrAction.review -> words(R.string.upnext_pr_why_review)
            pr.mergeable == null -> words(R.string.upnext_pr_why_mergeability)
            else -> words(R.string.native_ios_upnext_pr_lock_running)
        }
    }

    // Sessions.

    /** It reads the pull request and posts what it finds, without merging. */
    fun reviewRequest(pr: UpNextPr, baseBranch: String, prompt: String) =
        CreateSessionRequest(pr.repoPath, baseBranch, prompt, planGateEnabled = false)

    /** One train lands one repository: the one where most of Dependabot's are green and unblocked. Null when none is. */
    fun trainPlan(prs: List<UpNextPr>): TrainPlan? {
        val ready =
            prs.filter { it.band == UpNextPrBand.dependabot && it.blockReason == null && it.checks == ChecksState.success }
        val (repo, members) = ready.groupBy { it.repoPath }.maxByOrNull { it.value.size } ?: return null
        return TrainPlan(repo, members.first().repoLabel, members, ready.size - members.size)
    }

    /** How the prompt lists them. */
    fun trainLines(plan: TrainPlan): String = plan.prs.joinToString("\n") { "- #${it.number} ${it.title} — ${it.url}" }

    /** A train lands what was picked: it never plans, and is never steered elsewhere. */
    fun trainRequest(plan: TrainPlan, baseBranch: String, prompt: String) =
        CreateSessionRequest(
            plan.repoPath,
            baseBranch,
            prompt,
            planGateEnabled = false,
            autopilotEnabled = false,
            mergeTrainPrs = plan.prs.map { it.number },
        )

    // Dependabot's commands, as in the web app (`up-next-prs.ts`, `up-next-pr-copy.ts`).

    val ignores = listOf(Command.ignore_major, Command.ignore_minor, Command.ignore_patch)

    private val grouped = Regex("""^\s*Bumps the .+ group\b""")

    /** The name follows the server's rule, so that nothing is offered that it would refuse. */
    private val update = Regex("""^Updates `([@A-Za-z0-9][@A-Za-z0-9._/:+\[\],-]{0,213})` from """, RegexOption.MULTILINE)

    /**
     * What an ignore can be about, read off the description. Null is the update itself, where there is only one.
     * A grouped pull request has to name a dependency, so it may have none to offer.
     */
    fun ignoreTargets(body: String): List<String?> =
        if (grouped.find(body) == null) listOf(null) else update.findAll(body).map { it.groupValues[1] }.distinct().toList()

    fun level(command: Command): Words =
        words(
            when (command) {
                Command.ignore_major -> R.string.depcmd_level_major
                Command.ignore_minor -> R.string.depcmd_level_minor
                Command.ignore_patch -> R.string.depcmd_level_patch
                Command.recreate -> R.string.depcmd_recreate
                Command.unknown_default_open_api -> R.string.android_unknown
            }
        )

    fun confirmTitle(pr: UpNextPr, command: Command, dependency: String?): Words =
        when {
            command == Command.recreate -> words(R.string.depcmd_confirm_recreate_title, pr.number)
            dependency == null -> words(R.string.depcmd_confirm_ignore_title_this, level(command))
            else -> words(R.string.depcmd_confirm_ignore_title_dep, level(command), dependency)
        }

    fun confirmBody(pr: UpNextPr, command: Command, dependency: String?): Words =
        when {
            command == Command.recreate -> words(R.string.depcmd_confirm_recreate_body)
            dependency == null -> words(R.string.depcmd_confirm_ignore_body_this, pr.number, level(command))
            else -> words(R.string.depcmd_confirm_ignore_body_dep, pr.number, level(command), dependency)
        }
}
