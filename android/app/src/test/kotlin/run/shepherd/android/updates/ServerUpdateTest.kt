package run.shepherd.android.updates

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.UpdateDeployState
import run.shepherd.android.api.models.UpdateDirtyStatus
import run.shepherd.android.api.models.UpdateStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written
import run.shepherd.android.updates.ServerUpdate.Mode

/** The cases of `ServerUpdateModelTests.swift`, without TestFlight. */
@OptIn(ExperimentalCoroutinesApi::class)
class ServerUpdateTest {
    private fun dirty(dirty: Boolean, sig: String? = "s1") = UpdateDirtyStatus(dirty, listOf(" M a.ts"), 1, sig)

    private fun deploy(phase: String, log: String = "", reason: String? = null) =
        UpdateDeployState(phase, if (phase == "failed") 1 else null, log, reason)

    /** A null in a script fails the read. The last entry repeats. */
    private inner class Fake : UpdateServer {
        var behind: Long? = 2
        var probe: UpdateDirtyStatus? = dirty(false)
        var logs = listOf<UpdateDeployState?>(deploy("done"))
        var answer: Written<UpdateStart> = Written.Done(UpdateStart.Started)
        var probes = 0
        var reads = 0
        val starts = mutableListOf<String?>()

        private fun <T> read(value: T?): T = value ?: throw ServerProblemException(ServerProblem.Unreachable)

        override suspend fun status() = UpdateStatus(read(behind), "aaaaaaa", "bbbbbbb", emptyList(), 1)

        override suspend fun dirty(): UpdateDirtyStatus {
            probes++
            return read(probe)
        }

        override suspend fun log() = read(logs[reads++.coerceAtMost(logs.lastIndex)])

        override suspend fun start(discardSig: String?): Written<UpdateStart> {
            starts += discardSig
            return answer
        }
    }

    private inner class Bench(val scope: TestScope, val server: Fake = Fake()) {
        var reconnects = 0
        val live = MutableStateFlow(false)
        val update = ServerUpdate(server, live, scope.backgroundScope, { scope.currentTime }) { reconnects++ }

        /** As the sheet does it: nothing runs yet. */
        suspend fun open(): Mode {
            val logs = server.logs
            server.logs = listOf(deploy("idle"))
            update.open()
            server.logs = logs
            server.reads = 0
            return update.mode
        }

        fun runs(millis: Long = 20_000) {
            update.run()
            scope.runCurrent()
            scope.advanceTimeBy(millis)
            scope.runCurrent()
        }
    }

    @Test
    fun `the offer follows what the server says about itself`() = runTest {
        for ((behind, failed) in listOf(3L to false, 0L to false, null to true)) {
            val bench = Bench(this, Fake().apply { this.behind = behind })
            bench.live.value = true
            runCurrent()
            assertEquals(behind ?: 0, bench.update.behind)
            assertEquals(failed, bench.update.statusFailed)
        }
    }

    @Test
    fun `each opening reads the changes anew`() = runTest {
        val cases = listOf(dirty(false) to Mode.Clean, dirty(true) to Mode.Dirty, dirty(true, sig = null) to Mode.TooLarge, null to Mode.Clean)
        for ((probe, mode) in cases) {
            val bench = Bench(this, Fake().apply { this.probe = probe })
            assertEquals(Mode.Loading, bench.update.mode)
            assertEquals(mode, bench.open())
            bench.open()
            assertEquals(2, bench.server.probes)
        }
    }

    @Test
    fun `only the changes that were shown are thrown away`() = runTest {
        val bench = Bench(this, Fake().apply { probe = dirty(true, "shown") })
        bench.open()
        bench.server.answer = Written.Done(UpdateStart.Stale(dirty(true, "fresh")))
        bench.update.discard("shown")
        runCurrent()
        assertEquals(listOf<String?>("shown"), bench.server.starts)
        assertEquals("fresh", bench.update.dirty?.sig)
        assertTrue(bench.update.stale)
        assertEquals(Mode.Dirty, bench.update.mode)
        assertFalse(bench.update.updating)
    }

    @Test
    fun `a refusal shows the server's reason`() = runTest {
        val bench = Bench(this, Fake().apply { answer = Written.Refused(null, "no update available") })
        bench.open()
        bench.update.run()
        runCurrent()
        assertEquals(Words.Plain("no update available"), bench.update.error)
        assertEquals(Mode.Clean, bench.update.mode)
    }

    @Test
    fun `an update is followed through the restart, then the app reconnects`() = runTest {
        val bench = Bench(this, Fake().apply { logs = listOf(deploy("running", "install\nbuild\n"), null, deploy("done")) })
        bench.open()
        bench.update.run()
        bench.update.run()
        advanceTimeBy(1_600)
        assertEquals(Mode.Progress, bench.update.mode)
        assertEquals("build", bench.update.lastLine)
        advanceTimeBy(1_500)
        assertEquals(Mode.Progress, bench.update.mode, "a server that restarts doesn't answer")
        assertEquals(0, bench.reconnects)
        advanceTimeBy(1_500)
        assertEquals(Mode.Done, bench.update.mode)
        assertEquals(1, bench.reconnects)
        assertEquals(1, bench.server.starts.size)
    }

    @Test
    fun `a failed update shows its output, or the changes that stopped it`() = runTest {
        val plain = Bench(this, Fake().apply { logs = listOf(deploy("failed", "boom")) })
        plain.open()
        plain.runs()
        assertEquals(Mode.Failed, plain.update.mode)
        assertEquals("boom", plain.update.deploy?.log)
        for ((probe, mode) in listOf(dirty(true) to Mode.Dirty, dirty(false) to Mode.NowClean)) {
            val bench = Bench(this, Fake().apply { logs = listOf(deploy("failed", reason = "stale")); this.probe = probe })
            bench.open()
            bench.runs()
            assertEquals(2, bench.server.probes)
            assertTrue(bench.update.stale)
            assertEquals(mode, bench.update.mode)
        }
    }

    @Test
    fun `a server that stays away ends the wait after three minutes`() = runTest {
        val bench = Bench(this, Fake().apply { logs = listOf(null) })
        bench.open()
        bench.runs(170_000)
        assertEquals(Mode.Progress, bench.update.mode)
        advanceTimeBy(15_000)
        assertEquals(Mode.Failed, bench.update.mode)
        assertTrue(bench.update.gone)
        assertEquals(0, bench.reconnects)
    }

    @Test
    fun `a server that returns after the wait says how it ended`() = runTest {
        val ends =
            listOf(
                Triple(deploy("done"), 0L, Mode.Done),
                Triple(deploy("idle"), 2L, Mode.Clean),
                Triple(deploy("failed", "boom"), 2L, Mode.Failed),
                Triple(deploy("failed", reason = "dirty"), 2L, Mode.Dirty),
            )
        for ((end, behind, mode) in ends) for (reconnect in listOf(true, false)) {
            val bench = Bench(this, Fake().apply { logs = listOf(null); probe = dirty(true) })
            bench.open()
            bench.runs(190_000)
            assertTrue(bench.update.gone)
            bench.server.logs = listOf(end)
            bench.server.behind = behind
            if (mode == Mode.Clean) bench.server.probe = dirty(false)
            if (reconnect) bench.live.value = true else bench.update.open()
            runCurrent()
            assertFalse(bench.update.gone, "$end")
            assertEquals(mode, bench.update.mode, "$end, reconnect $reconnect")
        }
    }

    @Test
    fun `a sheet opened during an update doesn't wait forever when the server returns`() = runTest {
        for (end in listOf(deploy("idle"), deploy("done"))) {
            val bench = Bench(this, Fake().apply { logs = listOf(deploy("running"), null) })
            bench.live.value = true
            runCurrent()
            bench.update.open()
            assertEquals(0, bench.server.probes)
            bench.live.value = false
            advanceTimeBy(190_000)
            assertEquals(Mode.Failed, bench.update.mode)
            bench.server.logs = listOf(end)
            bench.live.value = true
            runCurrent()
            assertEquals(Mode.Clean, bench.update.mode, "$end")
        }
    }

    @Test
    fun `a failed update that was repaired elsewhere no longer counts as failed`() = runTest {
        val bench = Bench(this, Fake().apply { logs = listOf(deploy("failed", "boom")) })
        bench.open()
        bench.runs()
        assertEquals(Mode.Failed, bench.update.mode)
        bench.server.logs = listOf(deploy("done"))
        bench.server.behind = 0
        bench.live.value = true
        runCurrent()
        assertNull(bench.update.deploy)
        assertEquals(Mode.Done, bench.update.mode)
    }

    @Test
    fun `a lost start is followed only if it did start`() = runTest {
        val running = Bench(this, Fake().apply { answer = Written.Lost; logs = listOf(deploy("running")) })
        running.open()
        running.update.run()
        runCurrent()
        assertTrue(running.update.updating)
        for (log in listOf(deploy("done"), null)) {
            val bench = Bench(this, Fake().apply { answer = Written.Lost; logs = listOf(log) })
            bench.open()
            bench.update.run()
            runCurrent()
            assertFalse(bench.update.updating, "$log")
            assertEquals(words(R.string.android_plan_unconfirmed), bench.update.error)
        }
    }

    @Test
    fun `an update that runs already is followed`() = runTest {
        val bench = Bench(this, Fake().apply { logs = listOf(deploy("running"), deploy("running"), deploy("done")) })
        bench.live.value = true
        runCurrent()
        assertEquals(Mode.Progress, bench.update.mode)
        advanceTimeBy(5_000)
        assertEquals(Mode.Done, bench.update.mode)
        assertEquals(1, bench.reconnects)
    }

    @Test
    fun `the last line is the newest that says something`() {
        assertEquals("build", ServerUpdate.lastLine("install\n  build  \n\n"))
        assertNull(ServerUpdate.lastLine("\n \n"))
        assertEquals(160, ServerUpdate.lastLine("x".repeat(400))?.length)
    }
}
