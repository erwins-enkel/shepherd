package run.shepherd.android.updates

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexUpdateStatus
import run.shepherd.android.api.models.HerdrUpdateStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.StreamEvent
import run.shepherd.android.server.Written

/** The cases of `RunnerUpdatesModelTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class RunnerUpdatesTest {
    private fun herdrJson(extra: String = "", phase: String = "idle", revision: Int = 1) =
        """{"current":"0.8.2","latest":"0.9.3","updateAvailable":true,"notes":null,"checkedAt":1,"phase":"$phase","revision":$revision$extra}"""

    private val codex = """{"current":"0.160.1","latest":"0.162.1","updateAvailable":true,"notes":null,"checkedAt":1}"""

    private inner class Fake : RunnerServer {
        var herdr: suspend () -> HerdrUpdateStatus = { ShepherdJson.decodeFromString(herdrJson()) }
        var applied: suspend () -> Written<Unit> = { Written.Done(Unit) }
        val actions = mutableListOf<RunnerAction>()

        override suspend fun herdr() = herdr.invoke()

        override suspend fun codex(): CodexUpdateStatus = ShepherdJson.decodeFromString(codex)

        override suspend fun apply(action: RunnerAction): Written<Unit> {
            actions += action
            return applied()
        }
    }

    private inner class Bench(private val scope: TestScope, val server: Fake = Fake()) {
        val live = MutableStateFlow(true)
        private val frames = MutableSharedFlow<StreamEvent.Frame>()
        val updates = RunnerUpdates(server, live, frames, scope.backgroundScope).also { scope.runCurrent() }

        suspend fun tell(name: String, json: String) {
            frames.emit(StreamEvent.Frame(name, ShepherdJson.parseToJsonElement(json)))
            scope.runCurrent()
        }

        fun run(action: RunnerAction) {
            updates.run(action)
            scope.runCurrent()
        }

        fun connection(live: Boolean) {
            this.live.value = live
            scope.runCurrent()
        }
    }

    @Test
    fun `both updates show by themselves`() = runTest {
        val updates = Bench(this).updates
        assertTrue(updates.showsHerdr && updates.showsCodex)
        assertEquals("0.8.2" to "0.9.3", updates.herdr?.current to updates.herdr?.latest)
        assertTrue(updates.canRun(RunnerAction.UpdateHerdr) && updates.canRun(RunnerAction.UpdateCodex))
    }

    @Test
    fun `one that can't be read doesn't hide the other`() = runTest {
        val updates = Bench(this, Fake().apply { herdr = { throw ServerProblemException(ServerProblem.Unreachable) } }).updates
        assertNotNull(updates.herdrProblem)
        assertTrue(updates.showsCodex)
        assertFalse(updates.canRun(RunnerAction.UpdateHerdr))
    }

    @Test
    fun `the server's flags alone decide what can be done`() = runTest {
        val bench = Bench(this)
        suspend fun actions(extra: String): List<RunnerAction> {
            bench.tell("herdr-update:status", herdrJson(",$extra"))
            return bench.updates.herdrActions
        }
        assertEquals(emptyList(), actions(""""latestUnsupported":true"""))
        assertEquals(listOf<RunnerAction>(RunnerAction.DowngradeHerdr), actions(""""currentUnsupported":true,"downgradeTarget":"0.8.1""""))
        assertEquals(
            listOf(RunnerAction.UpdateHerdr, RunnerAction.DowngradeSandbox),
            actions(""""sandboxIdleRegressed":true,"sandboxDowngradeTarget":"0.6.9""""),
        )
        assertEquals(
            listOf<RunnerAction>(RunnerAction.RestartHerdr("0.9.3", "0.8.2")),
            actions(""""runtime":{"state":"restart_required","installedVersion":"0.9.3","serverVersion":"0.8.2"}"""),
        )
        fun runtime(state: String) = """"runtime":{"state":"$state","installedVersion":null,"serverVersion":null}"""
        assertEquals(listOf<RunnerAction>(RunnerAction.UpdateHerdr), actions(runtime("unknown")))
        assertEquals(emptyList(), actions(runtime("offline")))
    }

    @Test
    fun `an announcement wins over a slower read and an older revision`() = runTest {
        val hold = CompletableDeferred<HerdrUpdateStatus>()
        val bench = Bench(this, Fake().apply { herdr = { hold.await() } })
        bench.tell("herdr-update:status", herdrJson(revision = 4))
        hold.complete(ShepherdJson.decodeFromString(herdrJson(revision = 9)))
        runCurrent()
        assertEquals(4, bench.updates.herdr?.revision)
        bench.tell("herdr-update:status", herdrJson(revision = 3))
        assertEquals(4, bench.updates.herdr?.revision)
    }

    @Test
    fun `without the connection nobody knows how a Codex update ended`() = runTest {
        val hold = CompletableDeferred<Written<Unit>>()
        val bench = Bench(this, Fake().apply { applied = { hold.await() } })
        bench.run(RunnerAction.UpdateCodex)
        bench.run(RunnerAction.UpdateCodex)
        assertEquals(1, bench.server.actions.size)
        bench.connection(false)
        assertFalse(bench.updates.canRun(RunnerAction.UpdateCodex))
        hold.complete(Written.Offline)
        bench.connection(true)
        assertEquals(RunnerProgress(uncertain = true), bench.updates.codexProgress)
        bench.tell("codex-update:done", """{"ok":false,"from":"a","to":"a","error":"duplicate install","onPathBinary":"/fixture/codex"}""")
        assertEquals(
            RunnerProgress(succeeded = false, error = Words.Plain("duplicate install"), binary = "/fixture/codex"),
            bench.updates.codexProgress,
        )
    }

    @Test
    fun `herdr's result is found after the connection was lost`() = runTest {
        val bench = Bench(this)
        bench.tell("herdr-update:status", herdrJson(phase = "verifying", revision = 2))
        assertTrue(bench.updates.herdrProgress.busy)
        bench.connection(false)
        assertTrue(bench.updates.herdrProgress.uncertain)
        bench.server.herdr = { ShepherdJson.decodeFromString(herdrJson(""","result":{"ok":true,"from":"0.8.2","to":"0.9.3"}""", revision = 3)) }
        bench.connection(true)
        assertEquals(RunnerProgress(succeeded = true), bench.updates.herdrProgress)
    }

    @Test
    fun `while herdr is busy it is asked again`() = runTest {
        val bench = Bench(this)
        bench.server.herdr = { ShepherdJson.decodeFromString(herdrJson(phase = "installing", revision = 2)) }
        bench.run(RunnerAction.UpdateHerdr)
        assertTrue(bench.updates.herdrProgress.busy)
        bench.server.herdr = { ShepherdJson.decodeFromString(herdrJson(""","result":{"ok":true,"from":"a","to":"b"}""", revision = 3)) }
        advanceTimeBy(2_100)
        assertEquals(true, bench.updates.herdrProgress.succeeded)
        assertFalse(bench.updates.herdrProgress.busy)
    }

    @Test
    fun `the announced end counts, not a request that fails later`() = runTest {
        val hold = CompletableDeferred<Written<Unit>>()
        val bench = Bench(this, Fake().apply { applied = { hold.await() } })
        bench.run(RunnerAction.UpdateCodex)
        bench.tell("codex-update:done", """{"ok":true,"from":"a","to":"b"}""")
        hold.complete(Written.Lost)
        runCurrent()
        assertEquals(RunnerProgress(succeeded = true), bench.updates.codexProgress)
    }

    @Test
    fun `a refused action failed, a lost one is uncertain`() = runTest {
        for (action in listOf(RunnerAction.UpdateCodex, RunnerAction.UpdateHerdr)) {
            val bench = Bench(this)
            fun progress() = if (action == RunnerAction.UpdateCodex) bench.updates.codexProgress else bench.updates.herdrProgress
            bench.server.applied = { Written.Refused("runner_update_not_started") }
            bench.run(action)
            assertEquals(RunnerProgress(error = words(R.string.native_runner_failure)), progress())
            bench.server.herdr = { throw ServerProblemException(ServerProblem.Unreachable) }
            bench.server.applied = { Written.Lost }
            bench.run(action)
            assertEquals(RunnerProgress(uncertain = true), progress())
        }
    }

    @Test
    fun `after a lost herdr action only a result of its own counts`() = runTest {
        fun result(ok: Boolean, to: String) = ""","result":{"ok":$ok,"from":"0.8.1","to":"$to"}"""
        fun status(extra: String, revision: Int, phase: String = "idle"): suspend () -> HerdrUpdateStatus =
            { ShepherdJson.decodeFromString(herdrJson(extra, phase, revision)) }
        for (old in listOf("", result(true, "0.8.2"))) {
            val bench = Bench(this, Fake().apply { herdr = status(old, 1); applied = { Written.Lost } })
            // A plain check raises the revision too.
            bench.server.herdr = status(old, 2)
            bench.run(RunnerAction.UpdateHerdr)
            assertEquals(RunnerProgress(uncertain = true), bench.updates.herdrProgress, "old result: $old")
            bench.tell("herdr-update:status", herdrJson(old, revision = 3))
            assertEquals(RunnerProgress(uncertain = true), bench.updates.herdrProgress)
            bench.tell("herdr-update:status", herdrJson(result(true, "0.9.3"), revision = 4))
            assertEquals(RunnerProgress(succeeded = true), bench.updates.herdrProgress)
        }
        // Seen at work, so that even the same result is a new one.
        val again = result(false, "0.8.2")
        val bench = Bench(this, Fake().apply { herdr = status(again, 1); applied = { Written.Lost } })
        bench.server.herdr = status("", 2, "updating")
        bench.run(RunnerAction.UpdateHerdr)
        assertEquals(RunnerProgress(busy = true), bench.updates.herdrProgress)
        bench.tell("herdr-update:status", herdrJson(again, revision = 3))
        assertEquals(RunnerProgress(succeeded = false), bench.updates.herdrProgress)
    }

    @Test
    fun `a herdr action that never ran doesn't take over an old result`() = runTest {
        val old = ""","result":{"ok":true,"from":"0.8.1","to":"0.8.2"}"""
        val answers =
            mapOf(
                Written.Refused("runtime_changed", "changed") to Words.Plain("changed"),
                Written.Offline to words(R.string.native_error_offline),
            )
        for ((answer, error) in answers) {
            val hold = CompletableDeferred<Written<Unit>>()
            val bench = Bench(this, Fake().apply { herdr = { ShepherdJson.decodeFromString(herdrJson(old)) }; applied = { hold.await() } })
            bench.run(RunnerAction.UpdateHerdr)
            // The server may publish its status just before it refuses.
            bench.tell("herdr-update:status", herdrJson(old, revision = 2))
            hold.complete(answer)
            runCurrent()
            assertEquals(RunnerProgress(error = error), bench.updates.herdrProgress)
            bench.server.herdr = { ShepherdJson.decodeFromString(herdrJson(old, revision = 3)) }
            bench.updates.refresh()
            runCurrent()
            bench.tell("herdr-update:status", herdrJson(old, revision = 4))
            assertEquals(RunnerProgress(error = error), bench.updates.herdrProgress)
        }
    }

    @Test
    fun `the output is bounded, and an unreadable announcement changes nothing`() = runTest {
        val bench = Bench(this)
        repeat(220) { bench.tell("codex-update:log", """{"line":"$it"}""") }
        bench.tell("codex-update:status", "{}")
        assertEquals(200, bench.updates.codexProgress.log.size)
        assertEquals("219", bench.updates.codexProgress.log.last())
        assertTrue(bench.updates.showsCodex)
        assertNull(bench.updates.codexProblem)
    }
}
