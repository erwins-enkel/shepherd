package run.shepherd.android.actions

import run.shepherd.android.api.models.AutoMergeWait
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewFeedbackItem
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.merge.ClaudeHold
import run.shepherd.android.merge.EpicMerge
import run.shepherd.android.merge.ManualSteps
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.ProgressStrip
import run.shepherd.android.prompts.steerLock
import run.shepherd.android.prompts.takesEnter
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachinePart

/** What the session list says about one session's pull request right now. */
data class PrSituation(
    val session: Session,
    val git: GitState? = null,
    val verdict: ReviewVerdict? = null,
    val reviewing: Boolean = false,
    /** Shepherd's own merging has it. */
    val merging: Boolean = false,
    /** Null while that isn't known. */
    val alive: Boolean? = null,
    /** The agent waits at a question or prompt. */
    val prompting: Boolean = false,
    /** It is known whether the agent waits at one. */
    val promptKnown: Boolean = true,
    /** The list is current, and the session still there and within reach. Without that nothing is sent. */
    val writable: Boolean = true,
    /** It is known whether the critic is at it. */
    val reviewKnown: Boolean = true,
    /** The repository has the critic on. Null while that is unknown, as on a connected machine. */
    val criticOn: Boolean? = null,
    /** Set for a child of an epic. */
    val epic: EpicMerge? = null,
    val comments: List<ReviewFeedbackItem> = emptyList(),
    /** The server stopped sending comments by itself for a while. */
    val commentsPaused: Boolean = false,
    /** Changed files that the server merges only after someone looked at them. */
    val signOff: AutoMergeWait? = null,
    /** Claude Code Review or PR Steward holds up Shepherd's own merge. */
    val hold: ClaudeHold? = null,
    val owed: PostMergeSteps? = null,
    /** The last restart of its CI that failed on the way. */
    val restartFailure: CiRestartFailure? = null,
    /** Everything above was read at least once, so what is missing isn't there. */
    val complete: Boolean = true,
) {
    val base: String
        get() = git?.baseRefName ?: session.baseBranch

    /** Where [git] stands, which may be newer than the list's. An old failure counts unless the critic is known to be off. */
    fun kind(git: GitState): MergeKind =
        MergeRowRules.kind(
            git,
            merging,
            reviewing,
            criticFailed = criticOn != false && MergeRowRules.criticRetry(verdict, git.headSha) != null,
        )

    val steerLock: Int?
        get() = steerLock(prompting, promptKnown)

    val agentLive: Boolean
        get() = MergeRowRules.agentLive(session, alive)

    companion object {
        /** Null when the session isn't listed. */
        fun of(feed: FeedState, id: String, now: Long): PrSituation? {
            val session = feed.session(id) ?: return null
            val herd = feed.herdOf(id)
            val machine = feed.machineOf(id)
            val comments = herd.reviewComments?.get(id)
            val git = herd.git[id]
            return PrSituation(
                session,
                git,
                herd.verdicts[id],
                reviewing = id in herd.criticRunning,
                merging = HerdPartition.isMerging(session, now),
                alive = herd.agentAlive?.get(id),
                prompting = herd.blocks[id].takesEnter(),
                promptKnown = machine?.current(MachinePart.Blocks) != false,
                writable = feed.reaches(id) && session.archivedAt == null && session.status != SessionStatus.archived,
                reviewKnown = machine?.current(MachinePart.Verdicts, MachinePart.CriticRunning) != false,
                epic =
                    EpicMerge(
                            session.baseBranch,
                            stopped =
                                machine == null &&
                                    herd.drain?.values?.none { it.repoPath == session.repoPath && it.enabled } == true,
                        )
                        .takeIf { MergeRowRules.epicChild(session) },
                comments = comments?.items.orEmpty(),
                commentsPaused = comments?.autoPaused == true,
                signOff =
                    herd.autoMerge
                        ?.values
                        ?.flatMap { it.waiting.orEmpty() }
                        ?.firstOrNull { it.sessionId == id && it.code == MergeWaitCode.protected_paths }
                        ?.takeIf { git?.state == PrState.`open` },
                hold = ClaudeHold.of(git, ProgressStrip.waitOf(id, herd.autoMerge.orEmpty().values)),
                owed = ManualSteps.owed(herd.owedSteps?.get(id)),
                restartFailure = herd.restartFailures[id],
                complete =
                    // A machine doesn't pass on who waits for a sign-off or what is owed after the merge.
                    machine?.current(MachinePart.Verdicts, MachinePart.CriticRunning, MachinePart.ReviewComments, MachinePart.AgentAlive)
                        ?: (herd.reviewComments != null &&
                        herd.autoMerge != null &&
                        herd.agentAlive != null &&
                        herd.owedSteps != null),
            )
        }
    }
}
