package run.shepherd.android.merge

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdClassifier
import run.shepherd.android.herd.PrReadinessBlock
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** Where a pull request stands. Every kind but [Ready] and [Merged] locks the merge. */
enum class MergeKind {
    Merging,
    Draft,
    Conflict,
    Behind,
    CiFailed,
    CiRunning,
    NoChecks,
    Protected,
    Reviewing,
    ReviewFailed,
    Ready,
    Merged,
}

/** A merge into an epic's branch. [stopped]: the epic's run is known to stand still. */
data class EpicMerge(val branch: String, val stopped: Boolean)

/** Something that was measured. The text says it, the glyph only repeats it. */
data class MergeFact(val id: Id, val tone: Tone, val text: Words) {
    enum class Id { Ci, Critic, Base, Conflicts }

    enum class Tone(val glyph: String) { Ok("✓"), Pending("◌"), Fail("✗") }
}

enum class NextAction { Merge, FixCi, Rebase, End }

/** The one thing the card offers to do. */
data class NextStep(
    val action: NextAction,
    val mode: Mode = Mode.Button,
    /** Why it is locked, or what is said in place of the button. */
    val reason: Words? = null,
) {
    /** [Passive]: autopilot does it. */
    enum class Mode { Button, Locked, Passive }
}

/** When a critic that failed for technical reasons tries again, as the server planned it. */
data class CriticRetry(val at: Long?, val attempt: Long, val cap: Long)

/**
 * The state of a pull request, why its merge is locked, and the next step (`MergeRowRules.swift`).
 * The server doesn't look at CI or the critic when a person merges, so this is the lock for both.
 */
object MergeRowRules {
    fun visible(git: GitState?): Boolean =
        (git?.state == PrState.`open` || git?.state == PrState.merged) && git.number != null

    fun kind(git: GitState, merging: Boolean, reviewing: Boolean = false, criticFailed: Boolean = false): MergeKind {
        if (git.state == PrState.merged) return MergeKind.Merged
        if (merging || git.inMergeQueue == true) return MergeKind.Merging
        val block = HerdClassifier.prReadinessBlock(git)
        return when {
            block == PrReadinessBlock.Draft -> MergeKind.Draft
            block == PrReadinessBlock.Conflict -> MergeKind.Conflict
            block == PrReadinessBlock.Behind -> MergeKind.Behind
            git.checks == ChecksState.failure -> MergeKind.CiFailed
            git.checks == ChecksState.pending -> MergeKind.CiRunning
            awaitsChecks(git) -> MergeKind.NoChecks
            block == PrReadinessBlock.Blocked -> MergeKind.Protected
            reviewing -> MergeKind.Reviewing
            criticFailed -> MergeKind.ReviewFailed
            else -> MergeKind.Ready
        }
    }

    /** Null unless the critic failed on exactly this head. */
    fun criticRetry(verdict: ReviewVerdict?, headSha: String?): CriticRetry? =
        verdict
            ?.takeIf { it.decision == ReviewDecision.error && !headSha.isNullOrEmpty() && it.headSha == headSha }
            ?.let { CriticRetry(it.autoRetryAt, it.errorRound ?: 0, it.addressCap) }

    /**
     * GitHub reports no checks although the repository has CI for pull requests: it hasn't started, or
     * failed before it had a job. A state this version doesn't know isn't green either.
     */
    private fun awaitsChecks(git: GitState): Boolean =
        git.checks == ChecksState.unknown_default_open_api ||
            (git.checks == ChecksState.none && git.kind == ForgeKind.github && git.noCi != true)

    /** Why the merge is locked; null when it isn't. */
    fun blockedText(kind: MergeKind): Words? =
        when (kind) {
            MergeKind.Merging -> R.string.gitrail_merge_blocked_busy
            MergeKind.Draft -> R.string.gitrail_merge_blocked_draft
            MergeKind.Conflict -> R.string.gitrail_merge_blocked_conflict
            MergeKind.Behind -> R.string.gitrail_merge_blocked_behind
            MergeKind.CiFailed -> R.string.gitrail_merge_blocked_checks
            MergeKind.CiRunning -> R.string.gitrail_merge_blocked_pending
            MergeKind.NoChecks -> R.string.gitrail_merge_blocked_no_checks
            MergeKind.Protected -> R.string.gitrail_merge_blocked_protected
            MergeKind.Reviewing -> R.string.gitrail_merge_blocked_reviewing
            MergeKind.ReviewFailed -> R.string.gitrail_merge_blocked_review_failed
            MergeKind.Ready,
            MergeKind.Merged -> null
        }?.let { words(it) }

    fun label(kind: MergeKind, base: String): Words =
        when (kind) {
            MergeKind.Merging -> words(R.string.prrow_merging)
            MergeKind.Draft -> words(R.string.prrow_state_draft)
            MergeKind.Conflict -> words(R.string.prrow_state_conflict)
            MergeKind.Behind -> words(R.string.prrow_state_behind, base)
            MergeKind.CiFailed -> words(R.string.prrow_state_ci_failed)
            MergeKind.CiRunning -> words(R.string.prrow_state_ci_running)
            MergeKind.NoChecks -> words(R.string.prrow_state_no_checks)
            MergeKind.Protected -> words(R.string.prrow_state_protected)
            MergeKind.Reviewing -> words(R.string.prrow_state_reviewing)
            MergeKind.ReviewFailed -> words(R.string.prrow_state_review_failed)
            MergeKind.Ready -> words(R.string.gitrail_ready_to_merge)
            MergeKind.Merged -> words(R.string.prrow_state_merged)
        }

    /** Says where the work lands: in the checkout itself, in the epic's branch, or in the pull request's target. */
    fun mergeLabel(git: GitState, epicChild: Boolean): Int =
        when {
            git.kind == ForgeKind.local -> R.string.gitrail_merge_locally
            epicChild -> R.string.gitrail_merge_into_epic
            else -> R.string.prbadge_merge
        }

    /** An older child of an epic has only its branch to show for it. */
    fun epicChild(session: Session): Boolean = session.epicParent != null || epicBranch.matches(session.baseBranch)

    val epicBranch = Regex("""epic/\d+(-[a-z0-9-]+)?""")

    /** What wasn't measured is left out. [time] writes a time of day. */
    fun facts(
        git: GitState,
        verdict: ReviewVerdict?,
        reviewing: Boolean,
        base: String,
        /** Null while that is unknown, as on a connected machine. */
        criticOn: Boolean? = null,
        time: (Long) -> String,
    ): List<MergeFact> =
        if (git.state == PrState.merged) emptyList()
        else listOfNotNull(ciFact(git), criticFact(git, verdict, reviewing, criticOn == true, time), baseFact(git, base), conflictFact(git))

    private fun ciFact(git: GitState): MergeFact {
        val (tone, text) =
            when (git.checks) {
                ChecksState.success -> MergeFact.Tone.Ok to R.string.prrow_fact_ci_passing
                ChecksState.failure -> MergeFact.Tone.Fail to R.string.prrow_fact_ci_failed
                ChecksState.pending -> MergeFact.Tone.Pending to R.string.prrow_fact_ci_running
                else ->
                    MergeFact.Tone.Pending to
                        if (awaitsChecks(git)) R.string.prrow_fact_ci_no_checks else R.string.prrow_fact_ci_none
            }
        return MergeFact(MergeFact.Id.Ci, tone, words(text))
    }

    private fun criticFact(
        git: GitState,
        verdict: ReviewVerdict?,
        reviewing: Boolean,
        criticOn: Boolean,
        time: (Long) -> String,
    ): MergeFact? {
        val (tone, text) =
            when {
                reviewing -> MergeFact.Tone.Pending to words(R.string.prrow_fact_critic_reviewing)
                verdict == null -> {
                    if (!criticOn) return null
                    MergeFact.Tone.Pending to words(R.string.prrow_fact_critic_pending)
                }
                verdict.decision == ReviewDecision.commented ->
                    MergeFact.Tone.Ok to words(R.string.prrow_fact_critic_reviewed)
                verdict.decision == ReviewDecision.changes_requested ->
                    MergeFact.Tone.Fail to words(R.string.prrow_fact_critic_changes)
                else -> MergeFact.Tone.Fail to criticError(criticRetry(verdict, git.headSha), time)
            }
        return MergeFact(MergeFact.Id.Critic, tone, text)
    }

    private fun criticError(retry: CriticRetry?, time: (Long) -> String): Words =
        when {
            retry?.at != null ->
                words(R.string.prrow_fact_critic_error_retry, time(retry.at), retry.attempt, retry.cap)
            retry != null && retry.attempt >= retry.cap -> words(R.string.prrow_fact_critic_error_exhausted)
            else -> words(R.string.prrow_fact_critic_error)
        }

    private fun baseFact(git: GitState, base: String): MergeFact? =
        when {
            git.mergeStateStatus == MergeStateStatus.behind ->
                MergeFact(MergeFact.Id.Base, MergeFact.Tone.Fail, words(R.string.prrow_fact_base_behind, base))
            measuredClean(git) ->
                MergeFact(MergeFact.Id.Base, MergeFact.Tone.Ok, words(R.string.prrow_fact_base_current, base))
            else -> null
        }

    private fun conflictFact(git: GitState): MergeFact? =
        when {
            conflicting(git) ->
                MergeFact(MergeFact.Id.Conflicts, MergeFact.Tone.Fail, words(R.string.prrow_fact_conflicts))
            git.mergeable == true || measuredClean(git) ->
                MergeFact(MergeFact.Id.Conflicts, MergeFact.Tone.Ok, words(R.string.prrow_fact_no_conflicts))
            else -> null
        }

    private fun measuredClean(git: GitState): Boolean =
        git.mergeStateStatus == MergeStateStatus.clean ||
            git.mergeStateStatus == MergeStateStatus.unstable ||
            git.mergeStateStatus == MergeStateStatus.has_hooks

    /** Gitea reports a draft as not mergeable, which is no conflict. */
    private fun conflicting(git: GitState): Boolean =
        git.mergeStateStatus == MergeStateStatus.dirty || (git.mergeable == false && git.isDraft != true)

    fun checksCleared(git: GitState): Boolean = HerdClassifier.checksCleared(git.checks, git.noCi ?: false)

    /** Autopilot repairs CI and rebases by itself. What a running critic finds may already name the failure. */
    fun nextStep(kind: MergeKind, autopilot: Boolean, reviewing: Boolean, live: Boolean): NextStep {
        fun step(action: NextAction, passive: Int, locked: Int?) =
            when {
                autopilot -> NextStep(action, NextStep.Mode.Passive, words(passive))
                locked != null -> NextStep(action, NextStep.Mode.Locked, words(locked))
                !live -> NextStep(action, NextStep.Mode.Locked, words(R.string.prrow_locked_not_live))
                else -> NextStep(action)
            }
        return when (kind) {
            MergeKind.Merged -> NextStep(NextAction.End)
            MergeKind.CiFailed ->
                step(NextAction.FixCi, R.string.prrow_passive_ci, R.string.prrow_locked_critic.takeIf { reviewing })
            MergeKind.Behind,
            MergeKind.Conflict -> step(NextAction.Rebase, R.string.prrow_passive_rebase, null)
            else -> NextStep(NextAction.Merge)
        }
    }

    /** Whether the agent takes a message. Done only says that its turn is over, so its process must be known to run. */
    fun agentLive(session: Session, alive: Boolean?): Boolean =
        session.terminal != true &&
            alive != false &&
            when (session.status) {
                SessionStatus.running,
                SessionStatus.idle,
                SessionStatus.blocked -> true
                SessionStatus.done -> alive == true
                else -> false
            }

    /** What is typed into the agent's prompt. Always English, like the server's own. */
    fun steer(action: NextAction, git: GitState, base: String): String? =
        when (action) {
            NextAction.FixCi -> ciFixSteer(git)
            NextAction.Rebase -> rebaseSteer(base, conflicting(git))
            NextAction.Merge,
            NextAction.End -> null
        }

    private fun ciFixSteer(git: GitState): String {
        val head = "PR #${git.number ?: "?"} (head ${git.headSha.orEmpty().take(7)})"
        return "Shepherd: CI is failing on $head: run `gh pr checks${git.number?.let { " $it" }.orEmpty()}` once for the " +
            "failing checks. Read the logs with `gh run view <run-id> --log-failed`, fix the root cause, rebase onto " +
            "your PR's base and push. Don't watch the new run — Shepherd steers you when it finishes."
    }

    private fun rebaseSteer(base: String, conflict: Boolean): String =
        "Shepherd: your PR is ${if (conflict) "in conflict with" else "behind"} $base. Fetch origin and rebase your " +
            "branch onto origin/$base (never merge it in)${if (conflict) ", resolve the conflicts" else ""} and push " +
            "with --force-with-lease."

    /** The first failed job, or the list of all checks. */
    fun logsUrl(git: GitState): String? =
        git.jobs.orEmpty().firstNotNullOfOrNull { job -> webUrl(job.url).takeIf { job.state == ChecksState.failure } }
            ?: webUrl(git.url)?.let { it.trimEnd('/') + "/checks" }

    /** What may be opened in a browser. */
    fun webUrl(url: String?): String? = url?.takeIf { it.startsWith("https://") || it.startsWith("http://") }
}
