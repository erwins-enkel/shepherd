package run.shepherd.android.actions

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ExperimentRole
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.server.FeedState

/** In the order of the session menu. */
enum class SessionAction { Stop, Resume, Rename, Amend, Shelve, Ready, Recap, Relaunch, ContinueWith, RelaunchTrusted, End }

/** What decides which actions a session has. */
data class ActionSituation(
    val session: Session,
    val git: GitState?,
    /** Running also for a blocked session that still works. A command in the background is nothing to stop. */
    val shown: SessionStatus,
    /** The list is current and the session can be reached, so what is decided from it holds. */
    val live: Boolean,
    val now: Long,
) {
    companion object {
        /** Null when the session isn't listed (any more). */
        fun of(feed: FeedState, id: String, now: Long): ActionSituation? {
            val session = feed.session(id) ?: return null
            val herd = feed.herdOf(id)
            val shown = HerdPartition.displayStatus(session, herd.workingBlocked)
            return ActionSituation(session, herd.git[id], shown, feed.reaches(id), now)
        }
    }
}

/** A setting of one session over the default of its repository. */
data class Switch(
    /** Null while neither is known. */
    val on: Boolean?,
    /** The session has no setting of its own. */
    val inherited: Boolean,
    /** The default is on another machine, which doesn't tell. So nobody can say what the switch is at, only set it. */
    val untold: Boolean = false,
) {
    val settable: Boolean
        get() = on != null || untold
}

/** Which actions the operator is offered (`ActionRules.swift`, `IOSSessionActions.swift`). */
object ActionRules {
    fun offered(at: ActionSituation): List<SessionAction> =
        if (!at.live) emptyList() else SessionAction.entries.filter { allows(it, at) }

    /** Those of [offered] a card offers beside opening it. */
    fun quick(at: ActionSituation): List<SessionAction> =
        offered(at).filter { it in quick }

    private val quick = setOf(SessionAction.Stop, SessionAction.Resume, SessionAction.Shelve, SessionAction.Ready, SessionAction.End)

    private fun allows(action: SessionAction, at: ActionSituation): Boolean {
        val session = at.session
        if (session.status == SessionStatus.archived) return false
        val agent = session.terminal != true
        return when (action) {
            SessionAction.Stop -> agent && at.shown == SessionStatus.running
            SessionAction.Resume ->
                agent &&
                    (session.agentProvider == AgentProvider.codex || session.claudeSessionId.isNotEmpty()) &&
                    (session.status == SessionStatus.idle || session.status == SessionStatus.done)
            SessionAction.Rename,
            SessionAction.Amend,
            SessionAction.Recap,
            SessionAction.End -> true
            // A connected machine isn't asked: the server doesn't pass this on.
            SessionAction.Shelve -> session.host == null
            SessionAction.Ready ->
                agent &&
                    // The raw status: an agent that works while blocked isn't finished either.
                    session.status != SessionStatus.running &&
                    session.status != SessionStatus.blocked &&
                    (session.readyToMerge || at.git?.state == PrState.`open`)
            SessionAction.Relaunch -> relaunches(at)
            SessionAction.ContinueWith -> relaunches(at) && session.experimentRole != ExperimentRole.comparison
            // Only a session that ran confined has a sandbox to drop.
            SessionAction.RelaunchTrusted ->
                relaunches(at) &&
                    session.agentProvider != AgentProvider.codex &&
                    (session.sandboxApplied == SandboxProfile.standard || session.sandboxApplied == SandboxProfile.autonomous)
        }
    }

    /** Only work still in flight: a finished task would be done twice. */
    private fun relaunches(at: ActionSituation): Boolean =
        at.session.terminal != true &&
            !at.session.readyToMerge &&
            !at.session.autopilotComplete &&
            at.git?.state != PrState.merged &&
            !HerdPartition.isMerging(at.session, at.now)

    private fun automatic(at: ActionSituation): Boolean =
        at.live &&
            at.session.status != SessionStatus.archived &&
            at.session.terminal != true &&
            at.session.operatorAssistant != true

    /** Null when the session has no such switch. [repo] is null while it is unknown. */
    fun autopilot(at: ActionSituation, repo: RepoConfig?): Switch? =
        if (automatic(at)) switch(at, at.session.autopilotEnabled, repo?.autopilotEnabled) else null

    /** Also null where the server never merges on its own (`sessionFullAuto` in src/full-auto.ts). */
    fun autoMerge(at: ActionSituation, repo: RepoConfig?): Switch? {
        val session = at.session
        return if (automatic(at) && !neverMerges(session, repo)) switch(at, session.autoMergeEnabled, repo?.autoMergeEnabled) else null
    }

    /** The server never merges such a session on its own, whatever its switch says. */
    fun neverMerges(session: Session, repo: RepoConfig?): Boolean =
        MergeRowRules.epicChild(session) ||
            (session.agentProvider == AgentProvider.codex && !session.isolated) ||
            repo?.draftMode == true

    private fun switch(at: ActionSituation, own: Boolean?, repo: Boolean?) =
        Switch(own ?: repo, inherited = own == null, untold = own == null && at.session.host != null)
}
