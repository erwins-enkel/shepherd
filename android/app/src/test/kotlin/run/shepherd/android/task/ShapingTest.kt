package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.server.ShapeException
import run.shepherd.android.server.ShapeProblem

/** The round itself from `ComposeShapeCoreTests.swift`; what it does to a task is in [NewTaskTest]. */
@OptIn(ExperimentalCoroutinesApi::class)
class ShapingTest {
    private val server = FakeShapes()
    private val subject = ShapeSubject("/repos/a", "Rough", AgentProvider.claude, "default", TaskMode.Code)

    private fun TestScope.shaping() = Shaping(server, backgroundScope) { 1_000 }

    private fun TestScope.started(shaping: Shaping = shaping()) = shaping.also {
        it.start(subject)
        runCurrent()
    }

    @Test
    fun `what blocks it, the most pressing first`() {
        assertEquals(ShapeBlocker.Running, ShapeBlocker.of(true, TaskMode.Epic, null, ""))
        for (mode in listOf(TaskMode.Research, TaskMode.Plain)) assertEquals(ShapeBlocker.WrongMode, ShapeBlocker.of(false, mode, null, ""))
        for (mode in listOf(TaskMode.Code, TaskMode.Epic)) {
            assertEquals(ShapeBlocker.NoRepo, ShapeBlocker.of(false, mode, null, ""))
            assertEquals(ShapeBlocker.EmptyPrompt, ShapeBlocker.of(false, mode, "/repos/a", " \n"))
            assertNull(ShapeBlocker.of(false, mode, "/repos/a", "go"))
        }
    }

    @Test
    fun `a round is used once every question is answered`() = runTest {
        val shaping = started()
        assertNull(server.requests.single().model, "the default is the server's to know")
        val form = assertNotNull(shaping.form)
        assertFalse(shaping.canUseBrief)
        form.choose(form.questions[0], 1)
        form.write(form.questions[2], "Keep latency")
        assertTrue(shaping.canUseBrief)
        form.choose(form.questions[1], 1)
        form.choose(form.questions[1], 0)
        var brief: String? = null
        shaping.useBrief { brief = it }
        runCurrent()
        assertEquals("Brief", brief)
        assertEquals(
            listOf(
                RawAnswer("shape-questions", "single", listOf(1)),
                RawAnswer("shape-questions", "multi", listOf(0, 1)),
                RawAnswer("shape-questions", "text", text = "Keep latency"),
            ),
            server.briefs.single().answers,
        )
        assertFalse(shaping.visible)
    }

    @Test
    fun `without questions the draft is enough, and an unknown one is never made up`() = runTest {
        server.onShape = { shapeRound(questions = "") }
        assertTrue(started().canUseBrief)
        server.onShape = { shapeRound(questions = """{"id":"q","prompt":"?","kind":"future","options":["A"]}""") }
        assertFalse(started().canUseBrief)
    }

    @Test
    fun `a round that was discarded doesn't come back`() = runTest {
        val late = CompletableDeferred<Unit>()
        server.onShape = { shapeRound("late").also { late.await() } }
        val shaping = started()
        assertTrue(shaping.running)
        assertEquals(1_000, shaping.since)
        shaping.discard()
        server.onShape = { shapeRound("current") }
        started(shaping)
        late.complete(Unit)
        runCurrent()
        assertEquals("current", shaping.round?.draft?.problem)
        val brief = CompletableDeferred<String>()
        server.onBrief = { brief.await() }
        started(shaping.also { it.discard() }).form!!.run {
            choose(questions[0], 0)
            write(questions[2], "x")
        }
        var used: String? = null
        shaping.useBrief { used = it }
        runCurrent()
        assertTrue(shaping.composing)
        shaping.discard()
        brief.complete("late")
        runCurrent()
        assertNull(used)
    }

    @Test
    fun `a failure says whether another try can help`() = runTest {
        for ((problem, recoverable) in
            listOf(
                ShapeProblem.Timeout to true,
                ShapeProblem.SpawnFailed to true,
                ShapeProblem.Unavailable to false,
                ShapeProblem.EmptyPrompt to false,
            )) {
            server.onShape = { throw ShapeException(problem) }
            val shaping = started()
            assertEquals(problem, shaping.problem)
            assertEquals(recoverable, problem.recoverable)
            assertTrue(shaping.visible && !shaping.running)
            assertEquals(subject, shaping.subject)
        }
    }

    @Test
    fun `a brief that fails keeps the answers`() = runTest {
        server.onBrief = { throw ShapeException(ShapeProblem.NoBrief) }
        val shaping = started()
        val form = shaping.form!!
        form.choose(form.questions[0], 1)
        form.write(form.questions[2], "Keep latency")
        shaping.useBrief { error("there is none") }
        runCurrent()
        assertEquals(ShapeProblem.NoBrief, shaping.problem)
        assertFalse(ShapeProblem.NoBrief.recoverable)
        assertTrue(shaping.canUseBrief)
        assertTrue(form.isChosen(form.questions[0], 1))
    }
}
