package run.shepherd.android.herd

import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.IntegratedNote
import run.shepherd.android.epics.PendingSettle
import run.shepherd.android.epics.childOf
import run.shepherd.android.epics.epic

/** Which sessions have their work in an epic already, as far as [sources] know. */
class IntegratedNotes(private val sources: List<HerdSource>) {
    private val settles = PendingSettle.all(sources.flatMap { it.feed.herd.drain.orEmpty().values })
    private val open = settles.associateBy { it.key }
    private val remote = sources.flatMap { it.feed.remoteEpics.values.flatten() }

    fun of(at: Listed): IntegratedNote? {
        val instance = at.machine?.host?.instanceId ?: at.source.instance
        val grouped = here(at) ?: instance?.let { there(at, it) } ?: led(at)
        return PendingSettle.note(grouped, instance?.let { open[it to at.session.id] })
    }

    private fun here(at: Listed): IntegratedNote? {
        val parent = at.session.epicParent?.takeIf { at.machine == null } ?: return null
        val epic = at.source.epics[EpicKey(at.session.repoPath, parent)]?.epic
        val child = epic?.children?.firstOrNull { it.number == at.session.issueNumber }
        return if (IntegratedNote.isIntegrated(child, at.herd.git[at.session.id])) IntegratedNote(parent) else null
    }

    /** An epic of the machine it runs on. */
    private fun led(at: Listed): IntegratedNote? {
        val host = at.machine?.host ?: return null
        val epic =
            remote.firstOrNull { it.host.instanceId == host.instanceId && IntegratedNote.isIntegrated(it.childOf(at), at.herd.git[at.session.id]) }
        return epic?.let { IntegratedNote(it.parentIssueNumber, host) }
    }

    /** An epic of any server or machine may have sent its work to [instance]. */
    private fun there(at: Listed, instance: String): IntegratedNote? {
        for (epic in sources.flatMap { it.epics.values }.mapNotNull { it.epic } + remote.map { it.epic })
            for (child in epic.children) {
                val sent = child.elsewhere?.takeIf { it.host.instanceId == instance && it.sessionId == at.session.id }
                val settle = child.remoteSettle?.takeIf { it.host.instanceId == instance && it.sessionId == at.session.id }
                if ((sent ?: settle) == null || !IntegratedNote.isIntegrated(child, at.herd.git[at.session.id])) continue
                return IntegratedNote(epic.parentIssueNumber, at.machine?.host, settle?.reason)
            }
        return null
    }

    /** Those whose session no server lists. */
    fun unlisted(): List<PendingSettle> {
        val listed =
            sources.flatMapTo(mutableSetOf()) { source ->
                val own = source.instance?.let { instance -> source.feed.herd.sessions.map { instance to it.id } }.orEmpty()
                own + source.feed.machines.values.flatMap { machine -> machine.herd.sessions.map { machine.host.instanceId to it.id } }
            }
        return settles.filter { it.key !in listed }
    }
}
