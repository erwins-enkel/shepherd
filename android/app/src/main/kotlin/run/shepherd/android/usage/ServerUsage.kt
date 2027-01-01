package run.shepherd.android.usage

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.decodeFromJsonElement
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.StreamEvent

/** What is known about a server's usage. */
data class UsageState(
    /** Null until the server said so. */
    val limits: UsageLimits? = null,
    /** Why the last read failed. Then [limits] are the last known ones. */
    val problem: ServerProblem? = null,
    /** Whether there is a connection that brings changes. Without one, [limits] are the last known ones. */
    val live: Boolean = false,
) {
    val windows: List<UsageWindow> = limits?.let(UsageRules::windows).orEmpty()

    val current: Boolean
        get() = live && problem == null
}

/** The usage of one server: read with every new connection, then as the server announces it. */
class ServerUsage(private val read: suspend () -> UsageLimits, live: Flow<Boolean>, frames: Flow<StreamEvent.Frame>, scope: CoroutineScope) {
    private val mutableState = MutableStateFlow(UsageState())
    val state: StateFlow<UsageState> = mutableState.asStateFlow()

    /** Counts what was announced, so that a slow read doesn't overwrite something newer. */
    private var announced = 0

    init {
        scope.launch {
            frames.collect { frame ->
                if (frame.name != "usage:limits") return@collect
                val limits =
                    try {
                        ShepherdJson.decodeFromJsonElement<UsageLimits>(frame.data)
                    } catch (_: SerializationException) {
                        // An unreadable frame doesn't say that the last values still hold.
                        mutableState.update { it.copy(problem = ServerProblem.NotShepherd) }
                        return@collect
                    }
                announced++
                mutableState.update { it.copy(limits = limits, problem = null) }
            }
        }
        scope.launch {
            live.distinctUntilChanged().collectLatest { now ->
                mutableState.update { it.copy(live = now) }
                if (now) load()
            }
        }
    }

    private suspend fun load() {
        val before = announced
        try {
            val limits = read()
            if (before == announced) mutableState.update { it.copy(limits = limits, problem = null) }
        } catch (e: ServerProblemException) {
            if (before == announced) mutableState.update { it.copy(problem = e.problem) }
        }
    }
}
