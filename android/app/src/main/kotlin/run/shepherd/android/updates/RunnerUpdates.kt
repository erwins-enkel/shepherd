package run.shepherd.android.updates

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.decodeFromJsonElement
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexUpdateResult
import run.shepherd.android.api.models.CodexUpdateStatus
import run.shepherd.android.api.models.HerdrUpdateResult
import run.shepherd.android.api.models.HerdrUpdateStatus
import run.shepherd.android.api.models.RunnerUpdateLog
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.StreamEvent
import run.shepherd.android.server.Written

sealed interface RunnerAction {
    data object UpdateHerdr : RunnerAction

    data object DowngradeHerdr : RunnerAction

    data object DowngradeSandbox : RunnerAction

    /** With the versions the operator saw: the server refuses if they changed. */
    data class RestartHerdr(val installed: String, val server: String?) : RunnerAction

    data object UpdateCodex : RunnerAction
}

interface RunnerServer {
    /** @throws ServerProblemException */
    suspend fun herdr(): HerdrUpdateStatus

    /** @throws ServerProblemException */
    suspend fun codex(): CodexUpdateStatus

    suspend fun apply(action: RunnerAction): Written<Unit>
}

/** How the last action on a runner goes or went. */
data class RunnerProgress(
    val busy: Boolean = false,
    /** Nobody knows how it ended. */
    val uncertain: Boolean = false,
    val log: List<String> = emptyList(),
    /** Null while it isn't known. */
    val succeeded: Boolean? = null,
    val error: Words? = null,
    /** The Codex the server really runs, if that isn't the one that was updated. */
    val binary: String? = null,
) {
    /** There is something left to see. */
    val notable: Boolean
        get() = busy || uncertain || succeeded == false || error != null
}

/**
 * Updates of herdr and Codex on the server (`RunnerUpdatesModel.swift`). The server alone says what can be
 * done; versions aren't compared here. Used on the main thread.
 */
class RunnerUpdates(
    private val server: RunnerServer,
    live: Flow<Boolean>,
    frames: Flow<StreamEvent.Frame>,
    private val scope: CoroutineScope,
) {
    var herdr by mutableStateOf<HerdrUpdateStatus?>(null)
        private set

    var codex by mutableStateOf<CodexUpdateStatus?>(null)
        private set

    /** Why [herdr] or [codex] may be out of date. */
    var herdrProblem by mutableStateOf<ServerProblem?>(null)
        private set

    var codexProblem by mutableStateOf<ServerProblem?>(null)
        private set

    var herdrProgress by mutableStateOf(RunnerProgress())
        private set

    var codexProgress by mutableStateOf(RunnerProgress())
        private set

    private var connected by mutableStateOf(false)

    // Each counts up when something newer makes what is still on its way worthless.
    private var herdrReads = 0
    private var codexReads = 0
    private var herdrActionsSent = 0
    private var codexActionsSent = 0
    private var herdrRequest = false

    /** Set while it isn't known whether the last herdr action ran at all. */
    private var doubt: Doubt? = null

    /** [result]: that of the action before. The server keeps it until a new one starts. */
    private class Doubt(val result: HerdrUpdateResult?)

    private var poll: Job? = null

    init {
        scope.launch { frames.collect(::receive) }
        scope.launch {
            live.distinctUntilChanged().collect { now ->
                if (connected && !now) disconnected()
                connected = now
                if (now) refresh()
            }
        }
    }

    val showsHerdr: Boolean
        get() {
            val now = herdr ?: return herdrProgress.notable
            return now.updateAvailable ||
                now.currentUnsupported == true ||
                now.sandboxIdleRegressed == true ||
                now.runtime?.let { it.state != "ready" } == true ||
                herdrProgress.notable
        }

    val showsCodex: Boolean
        get() = codex?.updateAvailable == true || codexProgress.notable

    /** What the server offers for herdr. */
    val herdrActions: List<RunnerAction>
        get() {
            val now = herdr ?: return emptyList()
            if (now.currentUnsupported == true) return listOf(RunnerAction.DowngradeHerdr)
            val runtime = now.runtime
            if (runtime != null && runtime.state in listOf("restart_required", "offline"))
                return listOfNotNull(runtime.installedVersion?.let { RunnerAction.RestartHerdr(it, runtime.serverVersion) })
            if (now.latestUnsupported == true) return emptyList()
            return listOfNotNull(
                RunnerAction.UpdateHerdr.takeIf { now.updateAvailable },
                RunnerAction.DowngradeSandbox.takeIf { now.sandboxIdleRegressed == true },
            )
        }

    /** Never on what may be out of date: an action on herdr ends sessions. */
    fun canRun(action: RunnerAction): Boolean =
        connected &&
            if (action == RunnerAction.UpdateCodex) codex?.updateAvailable == true && codexProblem == null && !codexProgress.busy
            else action in herdrActions && herdrProblem == null && !herdrProgress.busy && !herdrRequest

    fun refresh() {
        scope.launch { loadHerdr() }
        scope.launch { loadCodex() }
    }

    private suspend fun loadHerdr() {
        val mine = ++herdrReads
        try {
            val read = server.herdr()
            if (mine == herdrReads) accept(read)
        } catch (e: ServerProblemException) {
            if (mine == herdrReads) herdrProblem = e.problem
        }
    }

    private suspend fun loadCodex() {
        val mine = ++codexReads
        try {
            val read = server.codex()
            if (mine == codexReads) accept(read)
        } catch (e: ServerProblemException) {
            if (mine == codexReads) codexProblem = e.problem
        }
    }

    fun run(action: RunnerAction) {
        if (!canRun(action)) return
        if (action == RunnerAction.UpdateCodex) updateCodex() else runHerdr(action)
    }

    private fun updateCodex() {
        val mine = ++codexActionsSent
        codexProgress = RunnerProgress(busy = true)
        scope.launch {
            val result = server.apply(RunnerAction.UpdateCodex)
            // Accepted: the end is announced. If it was announced already, or the connection broke, that counts.
            if (result is Written.Done || mine != codexActionsSent) return@launch
            codexProgress = codexProgress.copy(busy = false, uncertain = result == Written.Lost, error = errorOf(result))
        }
    }

    private fun runHerdr(action: RunnerAction) {
        val mine = ++herdrActionsSent
        herdrRequest = true
        doubt = Doubt(herdr?.result)
        herdrProgress = RunnerProgress(busy = true)
        updatePolling()
        scope.launch {
            val result = server.apply(action)
            herdrRequest = false
            if (result != Written.Lost) doubt = null
            if (result is Written.Done) loadHerdr()
            else if (mine == herdrActionsSent) {
                herdrProgress =
                    herdrProgress.copy(
                        busy = herdr?.phase.let { it != null && it != IDLE },
                        uncertain = result == Written.Lost,
                        error = errorOf(result),
                    )
                if (result == Written.Lost) loadHerdr()
            }
            updatePolling()
        }
    }

    /** Null for an answer that got lost: [RunnerProgress.uncertain] says that. */
    private fun errorOf(result: Written<Unit>): Words? =
        when (result) {
            is Written.Refused -> if (result.reason.isEmpty()) words(R.string.native_runner_failure) else Words.Plain(result.reason)
            Written.Offline -> words(R.string.native_error_offline)
            Written.Lost,
            is Written.Done -> null
        }

    private fun disconnected() {
        if (codexProgress.busy) {
            codexActionsSent++
            codexProgress = codexProgress.copy(busy = false, uncertain = true)
        }
        // A newer server still says afterwards how it ended.
        if (herdrProgress.busy) herdrProgress = herdrProgress.copy(busy = herdr?.phase != null, uncertain = true)
        updatePolling()
    }

    private fun receive(frame: StreamEvent.Frame) {
        when (frame.name) {
            "herdr-update:status" ->
                decoded<HerdrUpdateStatus>(frame.data)?.let {
                    herdrReads++
                    accept(it)
                }
            "codex-update:status" ->
                decoded<CodexUpdateStatus>(frame.data)?.let {
                    codexReads++
                    accept(it)
                }
            "herdr-update:log" -> decoded<RunnerUpdateLog>(frame.data)?.let { herdrProgress = herdrProgress.plus(it.line) }
            "codex-update:log" -> decoded<RunnerUpdateLog>(frame.data)?.let { codexProgress = codexProgress.plus(it.line) }
            "herdr-update:done" -> {
                // A newer server keeps the result in its status.
                if (herdr?.phase != null) return
                decoded<HerdrUpdateResult>(frame.data)?.let(::finish)
                refresh()
            }
            "codex-update:done" -> {
                codexActionsSent++
                val result = decoded<CodexUpdateResult>(frame.data)
                codexProgress =
                    codexProgress.copy(
                        busy = false,
                        uncertain = result == null,
                        succeeded = result?.ok,
                        error = result?.error?.let(Words::Plain),
                        binary = result?.onPathBinary,
                    )
                refresh()
            }
        }
    }

    private fun RunnerProgress.plus(line: String) = copy(log = (log + line).takeLast(LOG_LINES))

    /** Null when it can't be read: then what was known stays. */
    private inline fun <reified T> decoded(data: JsonElement): T? =
        try {
            ShepherdJson.decodeFromJsonElement<T>(data)
        } catch (_: SerializationException) {
            null
        }

    private fun accept(value: CodexUpdateStatus) {
        codex = value
        codexProblem = null
    }

    private fun accept(value: HerdrUpdateStatus) {
        if ((value.revision ?: 0) < (herdr?.revision ?: 0)) return
        herdr = value
        herdrProblem = null
        val phase = value.phase
        if (phase != null) {
            val idle = phase == IDLE
            if (!idle) doubt = null
            // An idle herdr alone doesn't say how the action ended; only a result of its own does.
            herdrProgress = herdrProgress.copy(busy = !idle || herdrRequest, uncertain = idle && herdrProgress.uncertain)
            val result = value.result
            if (idle && !herdrRequest && result != null && result != doubt?.result) finish(result)
        }
        updatePolling()
    }

    private fun finish(result: HerdrUpdateResult) {
        herdrActionsSent++
        doubt = null
        herdrProgress =
            herdrProgress.copy(busy = false, uncertain = false, succeeded = result.ok, error = result.error?.let(Words::Plain))
    }

    private fun updatePolling() {
        if (!herdrProgress.busy) {
            poll?.cancel()
            poll = null
        } else if (poll == null)
            poll =
                scope.launch {
                    while (true) {
                        delay(POLL_MS)
                        // On its own: the answer may end this loop.
                        scope.launch { loadHerdr() }
                    }
                }
    }

    private companion object {
        const val IDLE = "idle"
        const val POLL_MS = 2_000L
        const val LOG_LINES = 200
    }
}
