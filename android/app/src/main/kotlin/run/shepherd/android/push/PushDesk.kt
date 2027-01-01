package run.shepherd.android.push

import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.Serializable

/** One message that was shown, to recognize it when another server sends it too. */
@Serializable data class Delivered(val server: String, val what: String, val at: Long)

/**
 * What the registrations with several servers share: who reaches this phone itself, which session is
 * on the screen, and what was just shown. Every server sends on its own and knows nothing of the others.
 */
class PushDesk(private val phone: PushPhone, private val store: PushStore, private val now: () -> Long = System::currentTimeMillis) {
    private data class Open(val server: UUID, val instance: String?, val session: String)

    private val mutableDirect = MutableStateFlow(store.direct())

    /** The servers that send to this phone themselves, and who they are. One that never registered it isn't among them. */
    val direct: StateFlow<Map<UUID, String>> = mutableDirect.asStateFlow()

    // Guarded by this.
    private var open: Open? = null

    /** Null: [server] no longer sends. */
    @Synchronized
    fun sends(server: UUID, instance: String?) {
        if (direct.value[server] == instance) return
        store.saveDirect(server, instance)
        mutableDirect.value = if (instance == null) direct.value - server else direct.value + (server to instance)
    }

    /** Signed out of [server]: nothing it sends is shown any more, and nothing about it is kept. */
    @Synchronized
    fun forget(server: UUID) {
        phone.unregister(server)
        phone.clear(server)
        store.save(server, emptySet())
        store.save(server, categories = null)
        store.saveRelays(server, null)
        store.saveTold(server, null)
        sends(server, null)
    }

    /** Whose sessions [server], which is [own], needn't pass on. */
    fun coveredFor(server: UUID, own: String): List<String> =
        direct.value.filter { it.key != server && it.value != own }.values.distinct().sorted().take(MAX_COVERED)

    /** Shows [note] unless its session is on the screen or another server just sent the same. */
    @Synchronized
    fun show(server: UUID, note: PushNote) {
        if (isOpen(server, note) || isRepeat(server, note)) return
        phone.show(server, note)
    }

    private fun isOpen(server: UUID, note: PushNote): Boolean {
        val open = open ?: return false
        if (note.session != open.session) return false
        val instance = note.instance
        // Who it is from may be unknown on either side; then the sender decides.
        return if (instance == null || open.instance == null) server == open.server else instance == open.instance
    }

    /** Two servers that are connected to one machine both pass on its messages. */
    private fun isRepeat(server: UUID, note: PushNote): Boolean {
        val instance = note.instance ?: return false
        val what = "$instance\n${note.tag}\n${note.body}"
        val now = now()
        val recent = store.delivered.filter { now - it.at in 0..REPEAT_MS }
        if (recent.any { it.what == what && it.server != server.toString() }) return true
        // Stored, since each message may start the app anew.
        store.delivered = recent + Delivered(server.toString(), what, now)
        return false
    }

    /** [session] of [instance] is on the screen, so its notifications are done, whoever sent them. */
    @Synchronized
    fun opened(server: UUID, instance: String?, session: String) {
        open = Open(server, instance, session)
        for (owner in setOfNotNull(instance, server.toString())) phone.clear(owner, session)
    }

    @Synchronized
    fun closed(session: String) {
        if (open?.session == session) open = null
    }

    private companion object {
        /** What the server takes at most. */
        const val MAX_COVERED = 64
        const val REPEAT_MS = 2 * 60_000L
    }
}
