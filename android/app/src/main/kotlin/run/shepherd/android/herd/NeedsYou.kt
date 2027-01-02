package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GhPermissionRequest
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.ProgressStrip
import run.shepherd.android.server.FeedPart
import run.shepherd.android.server.MachineHerd
import run.shepherd.android.server.MachinePart

/** What a session needs the operator for. */
data class Need(
    val kind: Kind,
    /** Why, unless the kind says it all. */
    val reason: Words? = null,
) {
    /** In the order of the list. */
    enum class Kind {
        /** The agent can't go on without an answer or an action. */
        Waits,
        CiFailed,
        Ready,
    }
}

/**
 * Which sessions need the operator. It lists what waits for a person, and red or ready pull requests that
 * Shepherd doesn't take care of by itself. What can't be read doesn't count as taken care of.
 */
object NeedsYou {
    /** [need] is null when there is none. [unsure]: something that decides isn't known yet, or this app doesn't know it. */
    data class Turn(val need: Need? = null, val unsure: Boolean = false)

    /** Without these of a server, nobody can say that nothing needs the operator. */
    private val OF_SERVER =
        setOf(FeedPart.Git, FeedPart.WorkingBlocked, FeedPart.Blocks, FeedPart.Holds, FeedPart.AutoMerge, FeedPart.Drain)

    private val OF_MACHINE =
        arrayOf(MachinePart.Git, MachinePart.WorkingBlocked, MachinePart.Blocks, MachinePart.GhRequests, MachinePart.RepoRequests)

    fun of(at: Listed): Turn {
        val session = at.session
        if (session.status == SessionStatus.archived || session.terminal == true) return Turn()
        if (at.stage == HerdStage.Shelved || at.stage == HerdStage.Merged) return Turn()
        val hold = if (holdsKnown(at)) at.herd.holds?.get(session.id) else null
        val unsure = hold?.code == HoldCode.unknown_default_open_api
        waits(at)?.let { return Turn(it, unsure) }
        val turn =
            when {
                running(at) -> Turn()
                at.stage == HerdStage.CiFailed -> ciFailed(at)
                at.status == HerdStatus.Merge -> ready(at)
                else -> Turn()
            }
        return turn.copy(unsure = turn.unsure || unsure)
    }

    /** [source] said everything this rule goes by. */
    fun known(source: HerdSource): Boolean =
        source.feed.loaded && source.feed.live && source.feed.unread.none { it in OF_SERVER }

    fun known(machine: MachineHerd): Boolean = !machine.disconnected && machine.current(*OF_MACHINE)

    /**
     * Autopilot fixes red CI of [session] by itself. It does so after it was done too, except for the repair of a
     * landing (`ciReclaimable` in `src/autopilot.ts`). Null while the repository's [defaults] are being read.
     */
    fun autopilotFixesCi(session: Session, defaults: Map<String, RepoConfig?>): Boolean? =
        when {
            session.operatorAssistant == true || session.terminal == true -> false
            session.landingRepair == true && session.autopilotComplete -> false
            session.autopilotEnabled != null -> session.autopilotEnabled
            // Its repository is on another machine, which doesn't pass the setting on.
            session.host != null -> false
            session.repoPath !in defaults -> null
            else -> defaults[session.repoPath]?.autopilotEnabled == true
        }

    private fun running(at: Listed) = at.herd.shown(at.session) == SessionStatus.running

    private fun holdsKnown(at: Listed) =
        at.machine == null && at.herd.holds != null && FeedPart.Holds !in at.source.feed.unread

    private fun waits(at: Listed): Need? {
        val resting = !running(at)
        val session = at.session
        val asked = if (holdsKnown(at)) held(at, resting) else unheld(at, resting)
        // The merge alone is held up: then the pull request is what there is to do.
        val code = at.herd.holds?.get(session.id)?.code.takeIf { holdsKnown(at) }
        val merge = code == HoldCode.manualMinusSteps || code == HoldCode.automergeMinusHeld
        if (asked != null && !merge) return Need(Need.Kind.Waits, asked)
        if (session.autopilotPaused && resting) return Need(Need.Kind.Waits, Holds.paused(session.autopilotQuestion))
        val reason = asked ?: trainHold(at) ?: return null
        return Need(if (at.status == HerdStatus.Merge) Need.Kind.Ready else Need.Kind.Waits, reason)
    }

    private fun held(at: Listed, resting: Boolean): Words? {
        // The server holds every blocked session. Until it says so, the status does.
        val hold = at.herd.holds?.get(at.session.id) ?: return blockedLine(at, resting)
        return if (hold.code in Holds.requests || (resting && hold.code in Holds.awaiting)) Holds.line(hold) else null
    }

    /** The same from what the app reads besides, for a machine and for a server whose holds couldn't be read. */
    private fun unheld(at: Listed, resting: Boolean): Words? {
        val id = at.session.id
        val permission = at.herd.ghRequests?.get(id)
        val repository = at.herd.repoRequests?.get(id)
        return when {
            permission != null -> Holds.permission(permission.permission.takeIf { it != GhPermissionRequest.Permission.unknown_default_open_api }?.value)
            repository != null -> Holds.repository(repository.repo, repository.access)
            else -> blockedLine(at, resting)
        }
    }

    private fun blockedLine(at: Listed, resting: Boolean): Words? =
        if (resting && at.herd.shown(at.session) == SessionStatus.blocked) words(blocked(at.herd.blocks[at.session.id])) else null

    private fun blocked(block: BlockReason?): Int =
        when (block?.shape) {
            BlockReason.Shape.menu -> R.string.hold_blocked_menu
            BlockReason.Shape.yesMinusNo -> R.string.hold_blocked_yes_no
            BlockReason.Shape.awaitingMinusInput -> R.string.hold_blocked_awaiting_input
            else -> R.string.hold_blocked_generic
        }

    /** The server would merge by itself, but the operator has to clear something first. */
    private fun trainHold(at: Listed): Words? {
        val session = at.session
        if (at.machine != null || (session.status != SessionStatus.idle && session.status != SessionStatus.done)) return null
        if (at.herd.git[session.id]?.state != PrState.`open`) return null
        val code = ProgressStrip.waitOf(session.id, at.herd.autoMerge.orEmpty().values) ?: return null
        if (code !in ProgressStrip.operators) return null
        return ProgressStrip.operatorReason(code)?.let { words(R.string.hold_automerge_held, it) }
    }

    private fun ciFailed(at: Listed): Turn {
        val defaults = at.source.defaults
        val path = at.session.repoPath
        val fixes = autopilotFixesCi(at.session, defaults)
        val watching = ClaudeShip.deferring(at.herd.git[at.session.id], stewardDefer = true)
        val loading = at.machine == null && path !in defaults
        return when {
            fixes == true -> Turn()
            watching && at.machine == null && defaults[path]?.claudeShipStewardDefer == true -> Turn()
            fixes == null || (watching && loading) -> Turn(unsure = true)
            else -> Turn(Need(Need.Kind.CiFailed))
        }
    }

    private fun ready(at: Listed): Turn {
        val session = at.session
        val need = Turn(Need(Need.Kind.Ready))
        if (at.herd.git[session.id]?.inMergeQueue == true) return Turn()
        // What a machine's own merging and epics do isn't passed on.
        if (at.machine != null) return need
        if (MergeRowRules.epicChild(session))
            return if (session.auto && FeedPart.Drain !in at.source.feed.unread && at.herd.drain?.get(session.repoPath)?.enabled == true) Turn() else need
        return when (fullAuto(at)) {
            true -> Turn()
            false -> need
            null -> Turn(unsure = true)
        }
    }

    /** Shepherd merges it by itself. Null while the repository's settings are being read. */
    private fun fullAuto(at: Listed): Boolean? {
        val session = at.session
        if (session.operatorAssistant == true || session.autopilotEnabled == false || session.autoMergeEnabled == false) return false
        if (at.herd.autoMerge == null || FeedPart.AutoMerge in at.source.feed.unread) return false
        if (session.repoPath !in at.source.defaults) return null
        val repo = at.source.defaults[session.repoPath] ?: return false
        return (session.autopilotEnabled ?: repo.autopilotEnabled) &&
            (session.autoMergeEnabled ?: repo.autoMergeEnabled) &&
            !ActionRules.neverMerges(session, repo)
    }
}
