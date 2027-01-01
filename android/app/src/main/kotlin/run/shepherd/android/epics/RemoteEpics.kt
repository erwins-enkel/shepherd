package run.shepherd.android.epics

import java.util.UUID
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.Listed
import run.shepherd.android.server.FeedState

/** The epic as its machine knows it. Its path is a checkout there, and nothing to ask a server about. */
val RemoteEpic.epic: Epic
    get() =
        Epic(
            repoPath = repoPath,
            parentIssueNumber = parentIssueNumber,
            parentTitle = parentTitle,
            source = source,
            children = children,
            warnings = warnings,
            run = run,
            parentUrl = parentUrl,
            noDependencyEdges = noDependencyEdges,
            runEnd = runEnd,
            timing = timing,
            forecast = forecast,
            landingLocked = landingLocked,
        )

val RemoteEpic.key: EpicKey
    get() = EpicKey(repoPath, parentIssueNumber)

/** What its project is called, as for the machine's sessions ([Listed.repo]). */
val RemoteEpic.repoName: String
    get() = remoteSlug?.takeIf { it.isNotEmpty() }?.substringAfterLast('/') ?: HerdPartition.repoName(repoPath)

val RemoteEpic.disconnected: Boolean
    get() = connection.state == SessionConnection.State.disconnected

/** What holds the epic. From here it can only be looked at, so of the ways out only a session that is [listed] stays. */
fun RemoteEpic.hold(listed: (session: String) -> Boolean): EpicHold? =
    EpicHold.of(drain, parentIssueNumber)?.let { hold ->
        hold.copy(actions = hold.actions.filter { it is EpicHold.Action.OpenSession && listed(it.id) })
    }

fun FeedState.remoteEpic(host: String, key: EpicKey): RemoteEpic? = remoteEpics[host]?.firstOrNull { it.key == key }

/** An epic in the list: one of [server] itself, or one that its machine [host] leads. */
data class EpicPlace(val server: UUID, val key: EpicKey, val host: String? = null)

/** A session that works on [child] of an epic that isn't an epic of its own server. */
class Joined(val at: Listed, val child: EpicChild)

/**
 * Which epics connected machines lead, and which sessions belong to an epic led elsewhere: those an epic sent to
 * another machine, and those of a machine's own epics (`IOSMergedSessionPresentation.swift`).
 */
class EpicPlaces(sources: List<HerdSource>) {
    private class Member(val place: EpicPlace, val child: EpicChild)

    /** Each once, under the server that passes it on. Those of a machine that is connected to the phone itself are its own. */
    val remote: Map<EpicPlace, RemoteEpic>

    /** By machine and session there. */
    private val sent = mutableMapOf<Pair<String, String>, Member>()

    init {
        val direct = sources.filter { it.feed.loaded }.mapNotNullTo(mutableSetOf()) { it.instance }
        remote =
            sources
                .flatMap { source -> source.feed.remoteEpics.values.flatten().map { source to it } }
                .filter { (_, epic) -> epic.host.instanceId !in direct }
                // A server that reaches the machine knows more than one that doesn't.
                .sortedBy { (source, epic) -> if (source.feed.live && !epic.disconnected) 0 else 1 }
                .distinctBy { (_, epic) -> epic.host.instanceId to epic.key }
                .associate { (source, epic) -> EpicPlace(source.server, epic.key, epic.host.instanceId) to epic }
        for (source in sources)
            for ((key, entry) in source.epics)
                // One that no longer leads its repository has nobody at work.
                if (source.feed.herd.drain.orEmpty().values.any { it.repoPath == key.repo && it.epicParent == key.parent })
                    entry.epic?.let { send(EpicPlace(source.server, key), it.children) }
        for ((place, epic) in remote) send(place, epic.children)
    }

    private fun send(place: EpicPlace, children: List<EpicChild>) {
        for (child in children) {
            val there = child.elsewhere ?: continue
            sent.putIfAbsent(there.host.instanceId to (there.sessionId ?: continue), Member(place, child))
        }
    }

    /** What [at] works on. Null for one whose work is in the epic already: that is done. */
    fun of(at: Listed): Pair<EpicPlace, Joined>? {
        if (at.session.status == SessionStatus.archived) return null
        val member = (at.machine?.host?.instanceId ?: at.source.instance)?.let { sent[it to at.session.id] } ?: own(at) ?: return null
        if (IntegratedNote.isIntegrated(member.child, at.herd.git[at.session.id])) return null
        return member.place to Joined(at, member.child)
    }

    /** The epic its own machine leads. */
    private fun own(at: Listed): Member? {
        val host = at.machine?.host?.instanceId ?: return null
        return remote.firstNotNullOfOrNull { (place, epic) ->
            if (place.host == host) epic.childOf(at)?.let { Member(place, it) } else null
        }
    }
}

/** The child a session of the epic's own machine works on. The session on the epic's own issue has none. */
internal fun RemoteEpic.childOf(at: Listed): EpicChild? {
    val issue = at.session.issueNumber?.takeIf { at.session.repoPath == repoPath }
    if (issue == parentIssueNumber) return null
    return children.firstOrNull { it.sessionId == at.session.id } ?: children.firstOrNull { it.number == issue }
}
