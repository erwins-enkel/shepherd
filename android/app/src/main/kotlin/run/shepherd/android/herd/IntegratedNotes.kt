package run.shepherd.android.herd

import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.IntegratedNote
import run.shepherd.android.epics.PendingSettle

/** Which sessions have their work in an epic already, as far as [sources] know. */
class IntegratedNotes(private val sources: List<HerdSource>) {
    private val settles = PendingSettle.all(sources.flatMap { it.feed.herd.drain.orEmpty().values })
    private val open = settles.associateBy { it.key }

    fun of(at: Listed): IntegratedNote? {
        val instance = at.machine?.host?.instanceId ?: at.source.instance
        val grouped = if (at.machine == null) here(at) else there(at, at.machine.host.instanceId)
        return PendingSettle.note(grouped, instance?.let { open[it to at.session.id] })
    }

    private fun here(at: Listed): IntegratedNote? {
        val parent = at.session.epicParent ?: return null
        val epic = at.source.epics[EpicKey(at.session.repoPath, parent)]?.epic
        val child = epic?.children?.firstOrNull { it.number == at.session.issueNumber }
        return if (IntegratedNote.isIntegrated(child, at.herd.git[at.session.id])) IntegratedNote(parent) else null
    }

    /** An epic of any server may have sent its work to [instance]. */
    private fun there(at: Listed, instance: String): IntegratedNote? {
        for (epic in sources.flatMap { it.epics.values }.mapNotNull { it.epic })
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
