package run.shepherd.android.epics

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.StateFlow
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.FeedState

/** The epics of one server: how far they are, what can be done with each, and those that are finished. Used on the main thread. */
class ServerEpics(
    private val server: EpicServer,
    private val feed: StateFlow<FeedState>,
    news: StateFlow<Map<String, Long>>,
    /** Reads again what the server holds up and what is finished. */
    private val reread: () -> Unit,
    private val scope: CoroutineScope,
    now: () -> Long,
) {
    val directory = EpicDirectory(server, feed, scope, now)
    val completed = CompletedEpics(server, feed, news, reread, scope)
    private val controls = mutableMapOf<EpicKey, EpicControl>()

    /** The same one for the list and the epic's own screen. */
    fun control(key: EpicKey): EpicControl =
        controls.getOrPut(key) { EpicControl(key, server, directory, feed, reread, scope) }
}
