package run.shepherd.android.herd

import java.io.Serializable
import java.util.UUID
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Session
import run.shepherd.android.epics.EpicEntry
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd

/** A session in the list of several servers. [server] is the one that shows it, and that everything about it goes to. */
data class SessionKey(val server: UUID, val session: String) : Serializable

/** One connected server and what it says. */
data class HerdSource(
    val server: UUID,
    val name: String,
    /** What other servers call it, once that is known. */
    val instance: String?,
    val feed: FeedState,
    val epics: Map<EpicKey, EpicEntry> = emptyMap(),
    /** What its repositories decide for their sessions, as [run.shepherd.android.repo.RepoDefaults.state]. */
    val defaults: Map<String, RepoConfig?> = emptyMap(),
)

/** One row before it is a card. */
class Listed(
    val source: HerdSource,
    val session: Session,
    /** The machine it is mirrored from. */
    val machine: MachineHerd?,
    now: Long,
) {
    val key = SessionKey(source.server, session.id)
    val herd: HerdData = machine?.herd ?: source.feed.herd

    /** A machine passes on less than a server knows about its own sessions; what is missing counts as not happening. */
    val stage: HerdStage =
        if (machine == null) herd.stage(session, now)
        else HerdClassifier.stageOf(session, herd.git[session.id], HerdContext(now = now))

    /** A mirrored session's path means nothing here, so its project has the say. */
    val repo: String =
        session.remoteSlug?.takeIf { machine != null && it.isNotEmpty() }?.substringAfterLast('/')
            ?: HerdPartition.repoName(session.repoPath)

    val status: HerdStatus?
        get() = HerdStatus.of(herd.shown(session), stage)
}

/** Which server shows which session, so that each is in the list once (`IOSMergedSessionPresentation.swift`). */
class MergedHerd(private val sources: List<HerdSource>, private val now: Long) {
    private data class Owned(val instance: String, val session: String)

    /** The first connection that lists a session as its own. */
    private val owners = mutableMapOf<Owned, UUID>()

    /** The sessions of servers that haven't said who they are. */
    private val unkeyed = mutableSetOf<String>()

    init {
        for (source in sources) {
            val ids = source.feed.herd.sessions.map { it.id }
            if (source.instance == null) unkeyed += ids
            else for (id in ids) owners.putIfAbsent(Owned(source.instance, id), source.server)
        }
    }

    /** Those of [source] itself. One Shepherd under two addresses shows its sessions once. */
    fun own(source: HerdSource): List<Listed> =
        source.feed.herd.sessions
            .filter { source.instance == null || owners[Owned(source.instance, it.id)] == source.server }
            .map { Listed(source, it, null, now) }

    /**
     * The sessions of connected machines that no connection lists as its own, each once. A server that is
     * connected but has no list hides nothing: its sessions show through the others.
     */
    fun mirrored(): List<Listed> =
        sources
            .flatMap { source -> source.feed.machines.values.map { source to it } }
            // A server that reaches the machine knows more than one that doesn't.
            .sortedBy { (source, machine) -> if (source.feed.live && !machine.disconnected) 0 else 1 }
            .flatMap { (source, machine) ->
                machine.herd.sessions
                    // A cloned machine has the same ids. A screen that opens one gets the machine [FeedState.machineOf] names.
                    .filter { source.feed.machineOf(it.id)?.host?.instanceId == machine.host.instanceId && !listedDirectly(machine, it) }
                    .map { Listed(source, it, machine, now) }
            }
            .distinctBy { Owned(it.machine!!.host.instanceId, it.session.id) }

    private fun listedDirectly(machine: MachineHerd, session: Session) =
        Owned(machine.host.instanceId, session.id) in owners || session.id in unkeyed

    /** Whether all sessions of [machine] show directly, so that its copies are hidden. */
    fun hides(machine: MachineHerd): Boolean = machine.herd.sessions.all { listedDirectly(machine, it) }

    companion object {
        /** A single list keeps the server's order, which is by creation too. */
        fun inOrder(rows: List<Listed>): List<Listed> =
            if (rows.distinctBy { it.source.server to it.machine?.host?.instanceId }.size < 2) rows
            else rows.sortedBy { it.session.createdAt }
    }
}
