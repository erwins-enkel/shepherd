package run.shepherd.android.steers

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.Session
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SteerServer
import run.shepherd.android.server.Written

/** Why a change to the steers isn't known to be saved. */
sealed interface SteerSaveProblem {
    data object TooMany : SteerSaveProblem

    /** Shepherd said no, in its own words. */
    data class Refused(val reason: String) : SteerSaveProblem

    /** Nothing was saved. */
    data class Server(val problem: ServerProblem) : SteerSaveProblem

    /** The request left, and no usable answer came back. */
    data object Unconfirmed : SteerSaveProblem
}

/** One server's saved steers (`SteerLibrary.swift`). Used from the main thread only. */
class ServerSteers(
    private val server: SteerServer,
    private val scope: CoroutineScope,
    private val newId: () -> String,
) {
    /** The steer being written. */
    data class Draft(val steer: ComposeSteer, val isNew: Boolean)

    /** Null until they were read once. */
    var steers by mutableStateOf<List<ComposeSteer>?>(null)
        private set

    /** By path. Without a name, a repo's own steers stay hidden. */
    private var repoNames by mutableStateOf(emptyMap<String, String>())

    /** Why the last read failed; what is shown is then from before. */
    var loadProblem by mutableStateOf<ServerProblem?>(null)
        private set

    var saving by mutableStateOf(false)
        private set

    var saveProblem by mutableStateOf<SteerSaveProblem?>(null)
        private set

    var draft by mutableStateOf<Draft?>(null)
        private set

    /** Counts the writes, so a read that began before one doesn't undo it. */
    private var writes = 0

    fun barSteers(session: Session): List<ComposeSteer> =
        SteerScope.barSteers(steers.orEmpty(), repoNames[session.repoPath], session.agentProvider)

    suspend fun load() {
        val before = writes
        var problem: ServerProblem? = null
        try {
            val read = server.steers()
            if (writes == before) steers = read
        } catch (e: ServerProblemException) {
            problem = e.problem
        }
        try {
            repoNames = server.repoNames()
        } catch (e: ServerProblemException) {
            problem = problem ?: e.problem
        }
        loadProblem = problem
    }

    /** Opens the editor; null writes a new steer. */
    fun write(steer: ComposeSteer?) {
        if (saving) return
        saveProblem = null
        draft = Draft(steer ?: ComposeSteer(newId(), "", "", inSteerBar = true, onIssues = false), isNew = steer == null)
    }

    fun edit(change: ComposeSteer.() -> ComposeSteer) {
        if (!saving) draft = draft?.let { it.copy(steer = it.steer.change()) }
    }

    fun discard() {
        if (saving) return
        saveProblem = null
        draft = null
    }

    /** Keeps the draft unless the server took it. Its id makes saving it again safe. */
    fun saveDraft() {
        val steer = draft?.steer?.takeIf(SteerRules::valid) ?: return
        val trimmed =
            steer.copy(label = steer.label.trim(), text = steer.text.trim(), emoji = steer.emoji?.trim()?.ifEmpty { null })
        change { SteerRules.upserted(it, trimmed) }
    }

    fun remove(id: String) = change { SteerRules.removed(it, id) }

    fun move(id: String, neighbour: String, after: Boolean) = change { SteerRules.moved(it, id, neighbour, after) }

    /** The server takes only the whole list, so [edit] is applied to a fresh one: changes made elsewhere survive. */
    private fun change(edit: (List<ComposeSteer>) -> List<ComposeSteer>) {
        if (saving) return
        saving = true
        saveProblem = null
        writes++
        scope.launch {
            saveProblem = save(edit)
            if (saveProblem == null) draft = null
            saving = false
        }
    }

    private suspend fun save(edit: (List<ComposeSteer>) -> List<ComposeSteer>): SteerSaveProblem? {
        val fresh =
            try {
                server.steers()
            } catch (e: ServerProblemException) {
                return SteerSaveProblem.Server(e.problem)
            }
        steers = fresh
        val next = edit(fresh)
        if (next == fresh) return null
        if (next.size > SteerRules.MAX_STEERS) return SteerSaveProblem.TooMany
        return when (val result = server.save(next)) {
            is Written.Done -> {
                steers = result.value
                null
            }
            is Written.Refused -> SteerSaveProblem.Refused(result.reason)
            Written.Offline -> SteerSaveProblem.Server(ServerProblem.Unreachable)
            Written.Lost -> {
                try {
                    steers = server.steers()
                } catch (_: ServerProblemException) {
                    // The list stays as it was, and the problem says that this is open.
                }
                SteerSaveProblem.Unconfirmed
            }
        }
    }
}
