package run.shepherd.android.latency

import kotlin.math.ceil
import kotlin.math.max

/**
 * The server's own share of an answer, from its `Server-Timing` header (`src/server-timing.ts`): the time its
 * handler took and its longest standstill in the last minute. An older server sends neither.
 */
data class ServerTiming(val appMs: Double? = null, val lagMs: Double? = null) {
    companion object {
        /** Null when it says nothing usable. */
        fun parse(header: String?): ServerTiming? {
            var timing = ServerTiming()
            for (entry in header.orEmpty().split(",")) {
                val parts = entry.split(";").map { it.trim() }
                val duration =
                    parts.drop(1).firstNotNullOfOrNull { part ->
                        part.substringAfter("=", "").trim().toDoubleOrNull().takeIf { part.substringBefore("=").trim() == "dur" }
                    }
                if (duration == null || !duration.isFinite() || duration < 0) continue
                when (parts.first()) {
                    "app" -> timing = timing.copy(appMs = duration)
                    "lag" -> timing = timing.copy(lagMs = duration)
                }
            }
            return timing.takeIf { it != ServerTiming() }
        }
    }
}

/** One request as the phone saw it, up to the answer's headers. [at] in milliseconds. */
data class LatencySample(val at: Long, val totalMs: Double, val server: ServerTiming?) {
    /** The way there and back, with any wait before the handler. */
    val networkMs: Double?
        get() = server?.appMs?.let { max(0.0, totalMs - it) }
}

/** The newest requests to one server. Written from OkHttp's threads. */
class LatencyRecorder(private val capacity: Int = 40) {
    private val samples = ArrayDeque<LatencySample>()

    @Synchronized
    fun record(sample: LatencySample) {
        samples += sample
        while (samples.size > capacity) samples.removeFirst()
    }

    @Synchronized fun snapshot(): List<LatencySample> = samples.toList()
}

/** Which part is slow (`LatencyProbe.swift`, without what concerns its terminal). Null values are unknown. */
data class LatencyReport(
    val verdict: Verdict,
    val sampleCount: Int,
    val totalMedianMs: Double?,
    val totalP90Ms: Double?,
    val networkMedianMs: Double?,
    val serverMedianMs: Double?,
    /** The newest one: each covers the server's last minute. */
    val lagMs: Double?,
) {
    enum class Verdict {
        /** No recent request. */
        Measuring,
        Ok,
        NetworkSlow,
        ServerSlow,
        /** The server stood still, and a request of this phone waited for it. */
        ServerStalled,
        /** Slow, but an older server doesn't say why. */
        SlowUnknown,
    }

    companion object {
        private const val NETWORK_MS = 300.0
        private const val SERVER_MS = 800.0
        private const val LAG_MS = 1000.0
        private const val UNKNOWN_TOTAL_MS = 800.0
        private const val WINDOW = 300_000L
        private const val LAG_WINDOW = 60_000L

        fun of(samples: List<LatencySample>, now: Long): LatencyReport {
            val recent = samples.filter { now - it.at <= WINDOW }
            val total = percentile(recent.map { it.totalMs }, 0.5)
            val network = percentile(recent.mapNotNull { it.networkMs }, 0.5)
            val server = percentile(recent.mapNotNull { it.server?.appMs }, 0.5)
            val lag = recent.lastOrNull { it.server?.lagMs != null }?.server?.lagMs
            val felt = recent.filter { now - it.at <= LAG_WINDOW }.maxOfOrNull { it.totalMs }
            fun Double?.reaches(limit: Double) = this != null && this >= limit
            val verdict =
                when {
                    recent.isEmpty() -> Verdict.Measuring
                    lag.reaches(LAG_MS) && felt.reaches(LAG_MS) -> Verdict.ServerStalled
                    server.reaches(SERVER_MS) -> Verdict.ServerSlow
                    network.reaches(NETWORK_MS) -> Verdict.NetworkSlow
                    server == null && total.reaches(UNKNOWN_TOTAL_MS) -> Verdict.SlowUnknown
                    else -> Verdict.Ok
                }
            return LatencyReport(verdict, recent.size, total, percentile(recent.map { it.totalMs }, 0.9), network, server, lag)
        }

        /** Nearest rank. */
        private fun percentile(values: List<Double>, p: Double): Double? =
            values.sorted().let { it.getOrNull(ceil(p * it.size).toInt() - 1) }
    }
}
