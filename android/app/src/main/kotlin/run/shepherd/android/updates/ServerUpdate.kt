package run.shepherd.android.updates

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.UpdateDeployState
import run.shepherd.android.api.models.UpdateDirtyStatus
import run.shepherd.android.api.models.UpdateStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

sealed interface UpdateStart {
    data object Started : UpdateStart

    /** The tree changed since it was shown. Nothing was started. */
    data class Stale(val dirty: UpdateDirtyStatus) : UpdateStart
}

interface UpdateServer {
    /** @throws ServerProblemException */
    suspend fun status(): UpdateStatus

    /** The local changes that are in the way. @throws ServerProblemException */
    suspend fun dirty(): UpdateDirtyStatus

    /** How the update is going. @throws ServerProblemException */
    suspend fun log(): UpdateDeployState

    /** [discardSig] stands for the local changes that may be thrown away: exactly those, and no others. */
    suspend fun start(discardSig: String?): Written<UpdateStart>
}

/**
 * Updates the server this phone is connected to (`ServerUpdateModel.swift`, `local-update.svelte.ts`). It
 * follows the update through the restart, whether or not its sheet is open. Used on the main thread.
 */
class ServerUpdate(
    private val server: UpdateServer,
    live: Flow<Boolean>,
    private val scope: CoroutineScope,
    private val now: () -> Long,
    /** The updated server answers again. */
    private val onDone: () -> Unit,
) {
    /** What the sheet shows. */
    enum class Mode { Progress, Loading, Clean, Dirty, TooLarge, NowClean, Failed, Done }

    private enum class Probe { Pending, Clean, Dirty, Error }

    /** Null until the server said so. */
    var status by mutableStateOf<UpdateStatus?>(null)
        private set

    /** The server couldn't say whether there is an update. */
    var statusFailed by mutableStateOf(false)
        private set

    var dirty by mutableStateOf<UpdateDirtyStatus?>(null)
        private set

    private var probe by mutableStateOf(Probe.Pending)

    /** The list of changes was replaced and has to be confirmed again. */
    var stale by mutableStateOf(false)
        private set

    private var submitting by mutableStateOf(false)

    /** An update runs and is followed. */
    var updating by mutableStateOf(false)
        private set

    private var finished by mutableStateOf(false)

    var error by mutableStateOf<Words?>(null)
        private set

    /** The last that was heard of the update. */
    var deploy by mutableStateOf<UpdateDeployState?>(null)
        private set

    /** The server never came back, or not in time. */
    var gone by mutableStateOf(false)
        private set

    private var probes = 0

    init {
        scope.launch { live.distinctUntilChanged().filter { it }.collect { refresh() } }
    }

    val behind: Long
        get() = status?.behind ?: 0

    val busy: Boolean
        get() = submitting || updating

    private val failed: Boolean
        get() = gone || deploy?.phase == "failed"

    private val blocked: Boolean
        get() = deploy?.phase == "failed" && deploy?.reason in listOf("dirty", "stale")

    val mode: Mode
        get() =
            when {
                busy -> Mode.Progress
                finished -> Mode.Done
                failed && !blocked -> Mode.Failed
                blocked && probe == Probe.Error -> Mode.Failed
                blocked && probe == Probe.Clean -> Mode.NowClean
                probe == Probe.Pending -> Mode.Loading
                probe == Probe.Dirty -> if (dirty?.sig == null) Mode.TooLarge else Mode.Dirty
                // If the changes can't be read, the plain update still harms nothing.
                else -> Mode.Clean
            }

    /** The newest line of output while it runs. */
    val lastLine: String?
        get() = if (busy) deploy?.log?.let(::lastLine) else null

    private suspend fun refresh() {
        if (busy) return
        try {
            status = server.status()
            statusFailed = status?.error != null
            val log = server.log()
            if (busy) return
            // Started elsewhere, or before the app was closed.
            if (log.phase == RUNNING) follow() else if (failed) settle(log)
        } catch (_: ServerProblemException) {
            statusFailed = true
        }
    }

    /** An update that failed here, or was given up, may have ended differently since. */
    private suspend fun settle(log: UpdateDeployState) {
        gone = false
        if (log.phase == "failed") return fail(log)
        deploy = null
        finished = log.phase == "done" && behind == 0L
        // The sheet may be open without ever having read the changes.
        if (!finished) probe()
    }

    private suspend fun fail(log: UpdateDeployState) {
        deploy = log
        if (blocked) {
            stale = log.reason == "stale"
            probe()
        }
    }

    /** For the opened sheet. The changes don't keep still, so they are read each time. */
    suspend fun open() {
        error = null
        if (busy) return
        if (finished) {
            finished = false
            deploy = null
        }
        if (!failed) stale = false
        refresh()
        if (!busy) probe()
    }

    private suspend fun probe() {
        val mine = ++probes
        probe = Probe.Pending
        val read =
            try {
                server.dirty()
            } catch (_: ServerProblemException) {
                null
            }
        if (mine != probes) return
        dirty = read
        probe = if (read == null) Probe.Error else if (read.dirty) Probe.Dirty else Probe.Clean
    }

    fun run() = start(null)

    /** Throws away the changes with [sig], as they were shown and confirmed. */
    fun discard(sig: String) = start(sig)

    private fun start(discardSig: String?) {
        if (busy) return
        submitting = true
        error = null
        scope.launch {
            val result = server.start(discardSig)
            when (result) {
                is Written.Done ->
                    when (val step = result.value) {
                        UpdateStart.Started -> follow()
                        is UpdateStart.Stale -> {
                            dirty = step.dirty
                            probe = if (step.dirty.dirty) Probe.Dirty else Probe.Clean
                            stale = true
                        }
                    }
                is Written.Refused -> error = Words.Plain(result.reason)
                Written.Offline -> error = words(R.string.native_error_offline)
                Written.Lost -> if (isRunning()) follow() else error = words(R.string.android_plan_unconfirmed)
            }
            submitting = false
        }
    }

    private suspend fun isRunning(): Boolean =
        try {
            server.log().phase == RUNNING
        } catch (_: ServerProblemException) {
            false
        }

    private fun follow() {
        updating = true
        deploy = null
        gone = false
        finished = false
        stale = false
        scope.launch {
            var reached = now()
            while (updating) {
                delay(POLL_MS)
                val read =
                    try {
                        server.log()
                    } catch (_: ServerProblemException) {
                        // Expected while it restarts.
                        if (now() - reached > GIVE_UP_MS) {
                            gone = true
                            updating = false
                        }
                        continue
                    }
                reached = now()
                deploy = read
                when (read.phase) {
                    "done" -> {
                        finished = true
                        updating = false
                        onDone()
                        refresh()
                    }
                    "failed" -> {
                        updating = false
                        fail(read)
                    }
                }
            }
        }
    }

    companion object {
        private const val RUNNING = "running"
        private const val POLL_MS = 1_500L
        private const val GIVE_UP_MS = 3 * 60_000L
        private const val LINE = 160

        fun lastLine(log: String): String? = log.lines().map { it.trim() }.lastOrNull { it.isNotEmpty() }?.take(LINE)
    }
}
