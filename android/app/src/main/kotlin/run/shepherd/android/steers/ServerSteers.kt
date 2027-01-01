package run.shepherd.android.steers

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.dictation.WritingField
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

    /** For their names. Without one, a repo's own steers stay hidden. */
    private var repos by mutableStateOf(emptyList<Repo>())

    /** Why [steers] are from before, or missing. */
    private var steersProblem by mutableStateOf<ServerProblem?>(null)

    /** Why [repos] are from before, or missing. */
    private var namesProblem by mutableStateOf<ServerProblem?>(null)

    /** Why what is shown may be out of date or incomplete. */
    val loadProblem: ServerProblem?
        get() = steersProblem ?: namesProblem

    var saving by mutableStateOf(false)
        private set

    var saveProblem by mutableStateOf<SteerSaveProblem?>(null)
        private set

    var draft by mutableStateOf<Draft?>(null)
        private set

    /** Tells a draft from the ones before it. */
    var writing = 0
        private set

    /** Counts the lists that changes took from the server, so a read that began before one doesn't undo it. */
    private var adopted = 0

    fun barSteers(session: Session): List<ComposeSteer> =
        SteerScope.barSteers(steers.orEmpty(), SteerScope.repoName(session, repos), session.agentProvider)

    fun issueSteers(item: UpNextItem): List<ComposeSteer> = SteerScope.issueSteers(steers.orEmpty(), item, repos)

    suspend fun load() {
        val before = adopted
        try {
            val read = server.steers()
            if (adopted == before) {
                steers = read
                steersProblem = null
            }
        } catch (e: ServerProblemException) {
            if (adopted == before) steersProblem = e.problem
        }
        try {
            repos = server.repos()
            namesProblem = null
        } catch (e: ServerProblemException) {
            namesProblem = e.problem
        }
    }

    private fun adopt(list: List<ComposeSteer>) {
        adopted++
        steers = list
        steersProblem = null
    }

    /** Opens the editor; null writes a new steer. */
    fun write(steer: ComposeSteer?) {
        if (saving) return
        writing++
        saveProblem = null
        draft = Draft(steer ?: ComposeSteer(newId(), "", "", inSteerBar = true, onIssues = false), isNew = steer == null)
    }

    fun edit(change: ComposeSteer.() -> ComposeSteer) {
        if (!saving) draft = draft?.let { it.copy(steer = it.steer.change()) }
    }

    /** The prompt of the draft being written now. What is dictated late doesn't get into another one. */
    fun text(): WritingField {
        val mine = writing
        return WritingField({ draft?.takeIf { writing == mine }?.steer?.text.orEmpty() }) { text ->
            if (writing == mine) edit { copy(text = text.take(SteerRules.MAX_TEXT)) }
        }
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
        adopt(fresh)
        val next = edit(fresh)
        if (next == fresh) return null
        if (next.size > SteerRules.MAX_STEERS) return SteerSaveProblem.TooMany
        return when (val result = server.save(next)) {
            is Written.Done -> {
                adopt(result.value)
                null
            }
            is Written.Refused -> SteerSaveProblem.Refused(result.reason)
            Written.Offline -> SteerSaveProblem.Server(ServerProblem.Unreachable)
            Written.Lost -> {
                try {
                    adopt(server.steers())
                } catch (_: ServerProblemException) {
                    // The list stays as it was, and the problem says that this is open.
                }
                SteerSaveProblem.Unconfirmed
            }
        }
    }
}
