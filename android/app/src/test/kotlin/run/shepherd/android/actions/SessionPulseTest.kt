package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionCiRestartFailedEvent.Reason
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.SteerLogEntry
import run.shepherd.android.api.models.WorkflowJob
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.Written

/** The cases of `IOSPulseActionsTests.swift` and the pulse cases of `IOSSessionActionsTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionPulseTest {
    private val name = "verify / tests"
    private val running = session(status = SessionStatus.running)

    private fun job(elapsed: Long, name: String = this.name, typical: Long? = 60_000) =
        WorkflowJob(name, ChecksState.pending, startedAt = NOW - elapsed, typicalMs = typical)

    private fun pr(vararg jobs: WorkflowJob, checks: ChecksState = ChecksState.pending): GitState =
        git(checks = checks).copy(jobs = jobs.toList())

    private fun steers(vararg heads: String?, kind: String = "ci_fix") = heads.map { SteerLogEntry(1, kind, it) }

    private fun pulse(git: GitState?, steers: List<SteerLogEntry> = emptyList(), status: SessionStatus = SessionStatus.idle) =
        Pulse.of(session(status = status), git, steers, NOW)

    @Test
    fun `a job is overdue after half its usual time again, and at least three minutes`() {
        assertEquals(240_000.0, Pulse.overdueAfter(60_000))
        assertEquals(900_000.0, Pulse.overdueAfter(600_000))
        assertNull(pulse(pr(job(240_000))))
        assertNotNull(pulse(pr(job(240_001))))
    }

    @Test
    fun `the one furthest past its usual time is named`() {
        val long = job(950_000, "long", 600_000)
        val short = job(300_000, "short")
        val unknown = job(999_999, "unknown", null)
        assertEquals(Pulse.Overdue(short), pulse(pr(long, short, unknown)))
        assertNull(pulse(pr(unknown)))
        assertNull(pulse(pr(short.copy(startedAt = null), short.copy(state = ChecksState.success))))
    }

    @Test
    fun `three fixes in a row on one commit are a loop`() {
        fun count(vararg heads: String?) = Pulse.trailingFixes(steers(*heads))
        assertEquals(3, count("a", "a", "a"))
        assertEquals(1, count("a", "a", "b"))
        assertEquals(3, count("a", null, "a"))
        assertEquals(3, count("a", "", "a"))
        assertEquals(2, count("a", "b", null))
        assertEquals(3, count(null, null, null))
        assertEquals(2, Pulse.trailingFixes(steers("a") + steers(null, kind = "operator") + steers("a", "a")))
        assertNull(pulse(pr(checks = ChecksState.failure), steers("a", "a")))
        assertEquals(Pulse.Looping(3), pulse(pr(checks = ChecksState.failure), steers("a", null, "a")))
    }

    @Test
    fun `a loop comes first, and only an open pull request has a pulse`() {
        val log = steers("a", "a", "a")
        val late = pr(job(300_000))
        assertEquals(Pulse.Looping(3), pulse(late, log))
        assertNull(pulse(late.copy(checks = ChecksState.success), log))
        for (status in listOf(SessionStatus.blocked, SessionStatus.archived)) assertNull(pulse(late, log, status))
        assertNull(pulse(late.copy(state = PrState.closed), log))
        assertNull(pulse(late.copy(checks = ChecksState.failure)))
    }

    @Test
    fun `numbers read as in the web app`() {
        assertEquals("<1", Pulse.usualMinutes(59_999))
        assertEquals("~2", Pulse.usualMinutes(90_000))
        assertEquals("999", Pulse.tokens(999))
        assertEquals("1.2k", Pulse.tokens(1_200))
        assertEquals("3.4M", Pulse.tokens(3_400_000))
        assertEquals(words(R.string.pulse_summary_overdue, "tests", 5, "~1"), Pulse.Overdue(job(300_000)).summary(NOW))
    }

    private fun TestScope.overdue() = Bench(this).apply { pr = PrSituation(running, pr(job(300_000))) }

    private suspend fun TestScope.looping() =
        Bench(this, situation(running.copy(autopilotEnabled = true))).apply {
            pr = PrSituation(running, pr(checks = ChecksState.failure))
            server.steerLog = steers("a", "a", "a")
            actions.pulse.readSteers()
        }

    private fun Bench.restart() {
        actions.pulse.askRestart(name)
        actions.pulse.confirmRestart()
    }

    private fun failed(text: Words) = Feedback(text, Feedback.Tone.Failed)

    @Test
    fun `a restart is confirmed first and isn't repeated for three minutes`() = runTest {
        val bench = overdue()
        val pulse = bench.actions.pulse
        pulse.askRestart(name)
        assertEquals(name, pulse.asking)
        assertEquals(emptyList(), bench.server.calls)
        pulse.confirmRestart()
        advanceUntilIdle()
        assertEquals(listOf("restart $name"), bench.server.calls)
        assertEquals(Feedback(words(R.string.pulseactions_rerun_started, "tests"), Feedback.Tone.Done), bench.actions.feedback)
        assertTrue(pulse.isRestarting(name))
        bench.restart()
        advanceUntilIdle()
        assertEquals(1, bench.server.calls.size)
        bench.clock += 181_000
        assertFalse(pulse.isRestarting(name))
        bench.clock = NOW
        bench.pr = bench.pr!!.copy(git = git())
        assertFalse(pulse.isRestarting(name))
    }

    @Test
    fun `a refused restart says why and can be tried again`() = runTest {
        val bench = overdue()
        for ((reason, text) in
            listOf("unsupported" to R.string.pulseactions_rerun_unsupported, "no session" to R.string.pulseactions_rerun_failed)) {
            bench.server.plain = Written.Refused(null, reason)
            bench.restart()
            advanceUntilIdle()
            assertEquals(failed(words(text)), bench.actions.feedback)
            assertFalse(bench.actions.pulse.isRestarting(name))
        }
        bench.server.plain = Written.Lost
        bench.restart()
        advanceUntilIdle()
        assertEquals(Feedback.Tone.Warning, bench.actions.feedback?.tone)
        assertTrue(bench.actions.pulse.isRestarting(name), "it may be under way")
    }

    @Test
    fun `nothing is sent without a current list, during a review or twice at once`() = runTest {
        val bench = overdue()
        val late = bench.pr!!
        for (at in listOf(late.copy(writable = false), late.copy(reviewing = true), null)) {
            bench.pr = at
            bench.restart()
            bench.actions.pulse.takeOver()
            bench.actions.pulse.stop()
            assertNull(bench.actions.pulse.asking)
        }
        bench.pr = late
        bench.server.hold = CompletableDeferred()
        bench.restart()
        runCurrent()
        bench.restart()
        bench.actions.pulse.stop()
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("restart $name"), bench.server.calls)
    }

    @Test
    fun `a question about a job that finished goes away`() = runTest {
        val bench = overdue()
        bench.actions.pulse.askRestart(name)
        bench.pr = bench.pr!!.copy(git = git())
        bench.actions.pulse.sync()
        assertNull(bench.actions.pulse.asking)
    }

    @Test
    fun `in a loop the operator takes over or stops the agent`() = runTest {
        val bench = looping()
        bench.actions.pulse.takeOver()
        advanceUntilIdle()
        bench.actions.pulse.stop()
        advanceUntilIdle()
        assertEquals(listOf("autopilot false", "stop"), bench.server.calls)
        bench.server.plain = Written.Refused(null, "no")
        bench.actions.pulse.stop()
        advanceUntilIdle()
        assertEquals(failed(words(R.string.pulseactions_stop_failed)), bench.actions.feedback)
        bench.pr = bench.pr!!.copy(session = session())
        bench.now = situation(running.copy(autopilotEnabled = false))
        bench.actions.pulse.stop()
        bench.actions.pulse.takeOver()
        advanceUntilIdle()
        assertEquals(3, bench.server.calls.size)
    }

    @Test
    fun `a restart that fails later is told, even before its answer`() = runTest {
        val bench = overdue()
        bench.server.hold = CompletableDeferred()
        bench.restart()
        runCurrent()
        bench.pr = bench.pr!!.copy(restartFailure = CiRestartFailure(Reason.cancel, 1))
        bench.actions.pulse.sync()
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertFalse(bench.actions.pulse.isRestarting(name))
        assertEquals(failed(words(R.string.toast_ci_restart_cancel_failed, running.name)), bench.actions.feedback)
        bench.pr = bench.pr!!.copy(restartFailure = CiRestartFailure(Reason.rerun, 2))
        bench.actions.pulse.sync()
        assertEquals(failed(words(R.string.toast_ci_restart_rerun_failed, running.name)), bench.actions.feedback)
        bench.actions.dismissFeedback()
        bench.actions.pulse.sync()
        assertNull(bench.actions.feedback, "told once")
    }

    @Test
    fun `steers that can't be read stay as they were`() = runTest {
        val bench = looping()
        bench.server.steerLog = null
        bench.actions.pulse.readSteers()
        assertEquals(3, bench.actions.pulse.steers.size)
        assertNull(SessionPulse.steersKey(PrSituation(session(status = SessionStatus.done))))
        assertNotNull(SessionPulse.steersKey(PrSituation(running)))
    }
}
