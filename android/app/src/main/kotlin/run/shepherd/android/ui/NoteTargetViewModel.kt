package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.push.NoteTarget

/** The tapped notification, kept until the saved servers are read and its session can open. */
class NoteTargetViewModel : ViewModel() {
    val target = MutableStateFlow<NoteTarget?>(null)
}

/** One connected server, as far as a notification needs to know it. */
data class NoteServer(val server: UUID, val instance: String?, val sessions: Set<String>)

/**
 * Where a tap on [target] leads: to the server that sent it, or, when that only passed it on, to the
 * session's own server if it has the session. Null when the sender isn't connected.
 */
fun noteSession(target: NoteTarget, servers: List<NoteServer>): SessionKey? {
    val session = target.session ?: return null
    val sender = servers.firstOrNull { it.server == target.server } ?: return null
    val owner = target.instance?.takeIf { it != sender.instance }?.let { id -> servers.firstOrNull { it.instance == id && session in it.sessions } }
    return SessionKey((owner ?: sender).server, session)
}
