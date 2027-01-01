package run.shepherd.android.latency

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.latency.LatencyReport.Verdict
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** The cases of `LatencyProbeTests.swift` besides those about its terminal. */
class LatencyReportTest {
    private val now = 1_000_000_000L

    private fun sample(total: Double, app: Double? = null, lag: Double? = null, age: Long = 1) =
        LatencySample(now - age * 1000, total, if (app == null && lag == null) null else ServerTiming(app, lag))

    @Test
    fun `the server's timing is read, and anything else ignored`() {
        assertEquals(ServerTiming(12.5, 4200.0), ServerTiming.parse("app;dur=12.5, lag;dur=4200"))
        assertEquals(ServerTiming(3.0), ServerTiming.parse("app;dur=3"))
        assertEquals(ServerTiming(1.0), ServerTiming.parse("db;dur=9, app;desc=\"x\";dur=1.0"))
        for (header in listOf("app;dur=nope, lag;dur=-1", "", null)) assertNull(ServerTiming.parse(header))
    }

    @Test
    fun `only the newest requests are kept`() {
        val recorder = LatencyRecorder(capacity = 3)
        for (index in 0..4) recorder.record(sample(index.toDouble()))
        assertEquals(listOf(2.0, 3.0, 4.0), recorder.snapshot().map { it.totalMs })
    }

    @Test
    fun `network, server and a standstill are told apart`() {
        fun verdict(vararg samples: LatencySample) = LatencyReport.of(samples.toList(), now).verdict
        assertEquals(Verdict.Measuring, verdict())
        assertEquals(Verdict.Ok, verdict(sample(40.0, 5.0, 10.0)))
        assertEquals(Verdict.NetworkSlow, verdict(sample(520.0, 10.0, 0.0), sample(480.0, 8.0, 0.0)))
        assertEquals(Verdict.ServerSlow, verdict(sample(1900.0, 1850.0, 0.0)))
        assertEquals(Verdict.ServerStalled, verdict(sample(1400.0, 4.0, 5200.0)))
        // A standstill this phone never waited for, or waited for too long ago.
        assertEquals(Verdict.Ok, verdict(sample(60.0, 4.0, 5200.0)))
        assertEquals(Verdict.Ok, verdict(sample(1400.0, 4.0, age = 90), sample(60.0, 4.0, 5200.0)))
        assertEquals(Verdict.SlowUnknown, verdict(sample(1200.0), sample(1300.0)))
        assertEquals(Verdict.Ok, verdict(sample(40.0)))
    }

    @Test
    fun `old requests don't count, and the newest standstill does`() {
        val report =
            LatencyReport.of(
                listOf(sample(9000.0, 8000.0, age = 3600), sample(100.0, 10.0, 300.0), sample(200.0, 20.0, 900.0), sample(300.0, 30.0, 50.0)),
                now,
            )
        assertEquals(LatencyReport(Verdict.Ok, 3, 200.0, 300.0, 180.0, 20.0, 50.0), report)
    }

    @Test
    fun `each request is timed with what the server says`() {
        val server = FakeShepherd()
        try {
            server.on("GET /api/health") {
                MockResponse.Builder().addHeader("Server-Timing", "app;dur=2.5, lag;dur=7").body("""{"ok":true,"version":"1"}""").build()
            }
            val recorder = LatencyRecorder()
            val api = shepherdApi(server.url, OkHttpClient.Builder().addInterceptor(timing(recorder)).build())
            runBlocking { api.getHealth() }
            assertEquals(ServerTiming(2.5, 7.0), recorder.snapshot().single().server)
        } finally {
            server.close()
        }
    }

    @Test
    fun `a server that doesn't answer leaves the values unknown`() = runBlocking {
        val latency = ServerLatency(LatencyRecorder(), { throw ServerProblemException(ServerProblem.Unreachable) }, { now })
        latency.measure()
        assertFalse(latency.probing)
        assertNull(latency.report.totalMedianMs)
        assertEquals(Verdict.Measuring, latency.report.verdict)
    }
}
