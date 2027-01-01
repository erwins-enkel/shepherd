package run.shepherd.android.plan

import androidx.compose.ui.text.input.TextFieldValue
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
import run.shepherd.android.R
import run.shepherd.android.api.models.BuildStepInput
import run.shepherd.android.api.models.BuildStepStatus.active
import run.shepherd.android.api.models.BuildStepStatus.pending
import run.shepherd.android.api.models.BuildStepStatus.unknown_default_open_api
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.Written

/** The cases of `IOSBuildQueueTests.swift` about changing, approving and starting a queue. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionQueueTest {
    private val waiting = PlanSituation(session(), queue = queue())

    private fun TestScope.desk(now: PlanSituation = waiting) =
        Desk(backgroundScope, now).also { desk ->
            desk.server.queue = { steps -> Written.Done(saved(steps)) }
        }

    /** What a server makes of it. */
    private fun saved(steps: List<BuildStepInput>) =
        queue()
            .copy(
                steps =
                    steps.mapIndexed { i, it ->
                        run.shepherd.android.api.models.BuildStep(it.id ?: "new", it.title, it.detail.orEmpty(), pending, i.toLong())
                    }
            )

    private fun Desk.steps() = queue.rules(now)?.queue?.steps.orEmpty().map { it.id }

    @Test
    fun `each change starts from the answer to the one before`() = runTest {
        val desk = desk()
        desk.queue.move("step0", 1)
        runCurrent()
        assertEquals(listOf("step1", "step0"), desk.steps(), "before the list knows it")
        desk.queue.remove("step1")
        runCurrent()
        assertEquals(listOf("step0"), desk.steps())
        assertEquals(listOf("save step1:Step 1, step0:Step 0", "save step0:Step 0"), desk.server.calls)
        desk.now = waiting.copy(queue = queue(pending, pending, pending), queueNews = 1)
        assertEquals(3, desk.steps().size, "the list has something newer")
    }

    @Test
    fun `what was dictated for one draft doesn't get into the next`() = runTest {
        val queue = desk().queue
        queue.write(queue().steps[0])
        val first = queue.detail()
        first.edit(TextFieldValue("for the first"))
        assertEquals("for the first", queue.draft!!.detail)
        queue.discard()
        queue.write(queue().steps[1])
        val before = queue.draft
        first.edit(TextFieldValue("late"))
        assertEquals(before, queue.draft)
        queue.detail().edit(TextFieldValue("for the second"))
        assertEquals("for the second", queue.draft!!.detail)
    }

    @Test
    fun `a queue that was changed back shows as it is on the server`() = runTest {
        val desk = desk()
        desk.queue.remove("step0")
        runCurrent()
        assertEquals(listOf("step1"), desk.steps())
        // The phone's own change is announced, then the agent writes the first queue back.
        desk.now = waiting.copy(queueNews = 2)
        assertEquals(listOf("step0", "step1"), desk.steps())
        desk.queue.move("step0", 1)
        runCurrent()
        assertEquals("save step1:Step 1, step0:Step 0", desk.server.calls.last())
    }

    @Test
    fun `a change announced before its answer needs no answer`() = runTest {
        val desk = desk()
        desk.server.hold = CompletableDeferred()
        desk.queue.remove("step0")
        runCurrent()
        desk.now = waiting.copy(queue = queue(pending, pending, pending), queueNews = 1)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertEquals(3, desk.steps().size)
    }

    @Test
    fun `a step is edited in the newest queue by its id`() = runTest {
        val desk = desk()
        desk.queue.write(queue().steps[1])
        desk.queue.edit(" Test it ", "On a phone")
        desk.now = waiting.copy(queue = queue(pending, pending, pending))
        desk.queue.saveDraft()
        runCurrent()
        assertEquals(listOf("save step0:Step 0, step1:Test it, step2:Step 2"), desk.server.calls)
        assertNull(desk.queue.draft)
        desk.queue.write(null)
        desk.queue.edit("Ship it", "")
        desk.queue.saveDraft()
        runCurrent()
        assertTrue(desk.server.calls.last().endsWith("null:Ship it"))
    }

    @Test
    fun `an invalid step, one that is gone or a full queue sends nothing`() = runTest {
        val desk = desk()
        desk.queue.write(null)
        desk.queue.saveDraft()
        desk.queue.write(queue().steps[0].copy(id = "gone"))
        desk.queue.saveDraft()
        desk.now = waiting.copy(queue = queue(*Array(100) { pending }))
        desk.queue.write(null)
        desk.queue.edit("One more", "")
        desk.queue.saveDraft()
        runCurrent()
        assertEquals(emptyList(), desk.server.calls)
        assertNotNull(desk.queue.draft)
    }

    @Test
    fun `a failed save keeps the draft and says what is known`() = runTest {
        val desk = desk()
        desk.queue.write(null)
        desk.queue.edit("Ship it", "")
        for ((result, text) in
            listOf(
                Written.Offline to R.string.android_queue_not_saved,
                Written.Refused(null) to R.string.android_queue_not_saved,
                Written.Lost to R.string.android_plan_unconfirmed,
            )) {
            desk.server.queue = { result }
            desk.queue.saveDraft()
            runCurrent()
            assertEquals(words(text), desk.queue.notice)
            assertEquals("Ship it", desk.queue.draft?.title)
        }
        assertEquals(3, desk.refreshes)
    }

    @Test
    fun `a queue is approved once and then no longer edited`() = runTest {
        val desk = desk()
        desk.server.queue = { Written.Done(queue(approved = true)) }
        desk.server.hold = CompletableDeferred()
        desk.queue.approve()
        desk.queue.approve()
        desk.queue.move("step0", 1)
        runCurrent()
        assertTrue(desk.queue.busy)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        desk.queue.approve()
        desk.queue.remove("step0")
        runCurrent()
        assertEquals(listOf("approve"), desk.server.calls)
        assertEquals(true, desk.queue.rules(desk.now)?.queue?.approved)
    }

    @Test
    fun `an approved queue that never began is started once`() = runTest {
        val ready = PlanSituation(session(status = run.shepherd.android.api.models.SessionStatus.idle), queue = queue(approved = true))
        val desk = desk(ready.copy(prompting = true))
        desk.queue.start("Go on")
        runCurrent()
        desk.now = ready.copy(promptKnown = false)
        desk.queue.start("Go on")
        runCurrent()
        assertEquals(emptyList(), desk.server.calls, "its Enter would answer the prompt")
        desk.now = ready
        desk.server.steer = SendProblem.NotReached
        desk.queue.start("Go on")
        runCurrent()
        assertEquals(SendProblem.NotReached, desk.queue.problem)
        desk.server.steer = null
        desk.queue.start("Go on")
        runCurrent()
        assertEquals(words(R.string.buildqueue_action_sent), desk.queue.notice)
        desk.queue.start("Go on")
        runCurrent()
        assertEquals(2, desk.server.calls.size)
        assertFalse(desk.queue.canStart(desk.now, desk.queue.rules(desk.now)!!))
    }

    @Test
    fun `nothing is changed offline, while a plan decides or with an unknown status`() = runTest {
        for (now in
            listOf(
                waiting.copy(writable = false),
                waiting.copy(queue = queue(unknown_default_open_api, pending)),
                waiting.copy(queue = null),
            )) {
            val desk = desk(now)
            desk.queue.remove("step0")
            desk.queue.move("step0", 1)
            runCurrent()
            assertEquals(emptyList(), desk.server.calls)
        }
        val desk = desk(PlanSituation(planning(), gate(), queue = queue()))
        desk.queue.approve()
        desk.queue.start("Go on")
        desk.now = PlanSituation(session(), queue = queue(active, pending, approved = true))
        desk.queue.start("Go on")
        runCurrent()
        assertEquals(emptyList(), desk.server.calls)
    }
}
