package run.shepherd.android.herd

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus

data class BadgeMarker(val id: String, val text: Words, val tint: Tint)

/** Where a badge leads, and what that link is called. Only ever a web address. */
data class BadgeLink(val url: String, val label: Words)

data class SessionBadge(
    val id: String,
    val text: Words,
    val tint: Tint,
    val markers: List<BadgeMarker> = emptyList(),
    val link: BadgeLink? = null,
)

/** The badges of a card in the order of the iPhone app (`SessionBadges.swift`). */
object SessionBadges {
    /** Worth saying only when the sessions shown differ. The oldest ones name none: Claude. */
    fun showsCli(sessions: List<Session>): Boolean =
        sessions.distinctBy { it.agentProvider ?: AgentProvider.claude }.size > 1

    fun items(
        session: Session,
        block: BlockReason? = null,
        git: GitState? = null,
        verdict: ReviewVerdict? = null,
        reviewing: Boolean = false,
        showCli: Boolean = false,
        now: Long = 0,
    ): List<SessionBadge> =
        listOfNotNull(
            if (showCli) cli(session) else null,
            if (session.research == true) SessionBadge("research", words(R.string.research_badge_label), Tint.Muted)
            else null,
            if (session.terminal == true) SessionBadge("terminal", words(R.string.terminal_badge_label), Tint.Muted)
            else null,
            issue(session, git),
            pr(git),
            critic(verdict, reviewing, now),
            quota(block),
            autopilot(session, reviewing),
            sandbox(session),
            status(session, git, reviewing, now),
            if (session.manualSteps.isEmpty()) null
            else SessionBadge("manual-steps", words(R.string.unitrow_manual_steps, session.manualSteps.size), Tint.Amber),
        )

    private fun cli(session: Session): SessionBadge {
        val text =
            if (session.agentProvider == AgentProvider.codex) R.string.clibadge_label_codex
            else R.string.clibadge_label_claude
        return SessionBadge("cli", words(text), Tint.Muted)
    }

    /** Null for anything but http(s): what a server sends must not start another app. */
    private fun webUrl(url: String?): String? = url?.takeIf { it.toHttpUrlOrNull() != null }

    /** The launch data names the issue from the start, git only once the server has looked. */
    fun issue(session: Session, git: GitState?): SessionBadge? {
        val number = session.issueNumber ?: return null
        val text = words(R.string.issuebadge_label, number)
        val url = webUrl(session.launchMetadata?.issue?.url) ?: webUrl(git?.issueUrl)
        return SessionBadge("issue", text, Tint.Muted, link = url?.let { BadgeLink(it, text) })
    }

    private fun ci(git: GitState): BadgeMarker? {
        if (git.state != PrState.`open`) return null
        return when (git.checks) {
            ChecksState.success -> BadgeMarker("ci", words(R.string.activity_ci_success), Tint.Green)
            ChecksState.pending -> BadgeMarker("ci", words(R.string.activity_ci_pending), Tint.Amber)
            ChecksState.failure -> BadgeMarker("ci", words(R.string.activity_ci_failure), Tint.Red)
            ChecksState.none -> null
            ChecksState.unknown_default_open_api ->
                BadgeMarker("ci", words(R.string.gitrail_ci_status, words(R.string.android_unknown)), Tint.Muted)
        }
    }

    fun pr(git: GitState?): SessionBadge? {
        val number = git?.number
        val (text, linkLabel) =
            when (git?.state) {
                PrState.`open` ->
                    words(R.string.prbadge_open, number ?: 0) to number?.let { words(R.string.native_ios_epic_open_pr, it) }
                PrState.merged ->
                    if (number == null) words(R.string.prbadge_merged) to null
                    else
                        words(R.string.prbadge_merged_pr, number) to
                            words(R.string.prbadge_merged_open_label, number)
                PrState.closed ->
                    if (number == null) words(R.string.prbadge_closed) to null
                    else
                        words(R.string.prbadge_closed_pr, number) to
                            words(R.string.prbadge_closed_open_label, number)
                else -> return null
            }
        val url = webUrl(git.url)
        return SessionBadge(
            "pr",
            text,
            Tint.Muted,
            markers = listOfNotNull(ci(git), review(git), draft(git), stale(git)),
            link = if (url != null && linkLabel != null) BadgeLink(url, linkLabel) else null,
        )
    }

    private fun review(git: GitState): BadgeMarker? =
        when (git.latestReview?.state) {
            null -> null
            PrReviewState.approved -> BadgeMarker("review", words(R.string.prbadge_review_approved), Tint.Green)
            PrReviewState.commented -> BadgeMarker("review", words(R.string.prbadge_review_comment), Tint.Blue)
            else -> BadgeMarker("review", words(R.string.prbadge_review_changes), Tint.Amber)
        }

    private fun draft(git: GitState): BadgeMarker? =
        if (git.state == PrState.`open` && git.isDraft == true)
            BadgeMarker("draft", words(R.string.prbadge_draft), Tint.Muted)
        else null

    private fun stale(git: GitState): BadgeMarker? =
        when (HerdClassifier.prReadinessBlock(git)) {
            PrReadinessBlock.Behind -> BadgeMarker("stale", words(R.string.prbadge_behind), Tint.Amber)
            PrReadinessBlock.Conflict -> BadgeMarker("stale", words(R.string.prbadge_conflict), Tint.Amber)
            else -> null
        }

    fun critic(verdict: ReviewVerdict?, reviewing: Boolean, now: Long): SessionBadge? {
        // Rounds of rework replace the verdict. Only a stalled one gives way to a review in flight.
        if (verdict != null && verdict.addressRound > 0) {
            val status = HerdClassifier.addressStallStatus(verdict, now)
            if (status != AddressStallStatus.Stalled || !reviewing)
                return when (status) {
                    AddressStallStatus.Round -> {
                        val round = minOf(verdict.addressRound, verdict.addressCap)
                        SessionBadge("critic", words(R.string.criticbadge_round, round, verdict.addressCap), Tint.Amber)
                    }
                    AddressStallStatus.Final -> SessionBadge("critic", words(R.string.criticbadge_final), Tint.Amber)
                    AddressStallStatus.Stalled -> SessionBadge("critic", words(R.string.criticbadge_stalled), Tint.Red)
                }
        }
        if (reviewing) return SessionBadge("critic", words(R.string.criticbadge_reviewing), Tint.Amber)
        return when (verdict?.decision) {
            null -> null
            ReviewDecision.changes_requested -> SessionBadge("critic", words(R.string.criticbadge_changes), Tint.Amber)
            ReviewDecision.commented -> SessionBadge("critic", words(R.string.criticbadge_commented), Tint.Blue)
            else -> SessionBadge("critic", words(R.string.criticbadge_error), Tint.Muted)
        }
    }

    private fun quota(block: BlockReason?): SessionBadge? {
        val text =
            when (HerdPartition.quotaKind(block)) {
                BlockReason.QuotaKind.rework -> R.string.unitrow_quota_rework
                BlockReason.QuotaKind.review -> R.string.unitrow_quota_review
                BlockReason.QuotaKind.error -> R.string.unitrow_quota_error
                else -> return null
            }
        return SessionBadge("quota", words(text), Tint.Amber)
    }

    fun autopilot(session: Session, reviewing: Boolean): SessionBadge? =
        when {
            reviewing -> null
            session.autopilotPaused ->
                SessionBadge("needs-you", words(R.string.session_autopilot_paused_label), Tint.Amber)
            session.autopilotComplete ->
                SessionBadge("autopilot", words(R.string.session_autopilot_complete_label), Tint.Green)
            // Autopilot steers Codex through its launch and its conversation; without both it can't.
            session.autopilotEnabled == true &&
                session.agentProvider == AgentProvider.codex &&
                (session.codexLaunchId.isNullOrEmpty() || session.providerSessionId.isNullOrEmpty()) &&
                session.research != true ->
                SessionBadge("autopilot", words(R.string.session_autopilot_unavailable_label), Tint.Muted)
            else -> null
        }

    private fun sandbox(session: Session): SessionBadge? {
        val (text, tint) =
            when {
                session.sandboxDegraded == true -> R.string.session_sandbox_degraded_label to Tint.Amber
                session.sandboxApplied == SandboxProfile.autonomous ->
                    if (session.egressDegraded == true) R.string.session_sandbox_egress_degraded_label to Tint.Amber
                    else R.string.session_sandbox_autonomous_label to Tint.Muted
                session.sandboxApplied == SandboxProfile.standard ->
                    R.string.session_sandbox_standard_label to Tint.Muted
                session.sandboxApplied == SandboxProfile.trusted && session.auto ->
                    R.string.session_sandbox_unconfined_label to Tint.Amber
                else -> return null
            }
        return SessionBadge("sandbox", words(text), tint)
    }

    /** At most one. Unlike the list's stages this doesn't ask whether the agent is reworking. */
    fun status(session: Session, git: GitState?, reviewing: Boolean, now: Long): SessionBadge? {
        val idle = session.status != SessionStatus.running && session.status != SessionStatus.blocked
        if (
            git?.state == PrState.`open` &&
                HerdClassifier.checksCleared(git.checks, git.noCi ?: false) &&
                idle &&
                !reviewing
        ) {
            git.reviewBlock?.let {
                return SessionBadge("status", words(R.string.unitrow_changes_requested, it.reviewer), Tint.Amber)
            }
            if (git.mergeStateStatus == MergeStateStatus.blocked)
                return SessionBadge("status", words(R.string.unitrow_merge_blocked), Tint.Amber)
        }
        return when {
            HerdPartition.isMerging(session, now) ->
                SessionBadge("status", words(R.string.status_merging), Tint.Amber)
            session.readyToMerge -> SessionBadge("status", words(R.string.status_ready_to_merge), Tint.Green)
            else -> null
        }
    }
}
