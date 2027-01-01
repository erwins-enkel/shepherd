package run.shepherd.android.latency

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import okhttp3.Interceptor
import run.shepherd.android.server.ServerProblemException

/** Times every request that goes through it. */
internal fun timing(recorder: LatencyRecorder) = Interceptor { chain ->
    val start = System.nanoTime()
    val response = chain.proceed(chain.request())
    val ms = (System.nanoTime() - start) / 1e6
    recorder.record(LatencySample(System.currentTimeMillis(), ms, ServerTiming.parse(response.header("Server-Timing"))))
    response
}

/** How quickly one server answers. Used on the main thread. */
class ServerLatency(
    private val recorder: LatencyRecorder,
    /** One small request. @throws ServerProblemException */
    private val probe: suspend () -> Unit,
    private val now: () -> Long,
) {
    var report by mutableStateOf(LatencyReport.of(emptyList(), 0))
        private set

    var probing by mutableStateOf(false)
        private set

    suspend fun measure() {
        if (probing) return
        probing = true
        try {
            repeat(PROBES) { probe() }
        } catch (_: ServerProblemException) {
            // The connection's own state says that the server doesn't answer. Here it only brings no new value.
        } finally {
            probing = false
            refresh()
        }
    }

    /** Measures, then keeps the report current until it is cancelled. */
    suspend fun watch() {
        measure()
        while (true) {
            delay(REFRESH_MS)
            refresh()
        }
    }

    private fun refresh() {
        report = LatencyReport.of(recorder.snapshot(), now())
    }

    private companion object {
        const val PROBES = 3
        const val REFRESH_MS = 3_000L
    }
}
