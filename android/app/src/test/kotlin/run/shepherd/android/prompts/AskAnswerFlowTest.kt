package run.shepherd.android.prompts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.prompts.AskAnswerFlow.Status
import run.shepherd.android.server.AnswerOutcome

/** The cases of `AskAnswerFlowTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class AskAnswerFlowTest {
    private val sent = mutableListOf<List<RawAnswer>>()
    private var outcome: suspend (String) -> AnswerOutcome = { AnswerOutcome.Delivered }
    private val flow = AskAnswerFlow { id, answers ->
        sent += answers
        outcome(id)
    }

    private fun fill(ask: PendingAsk) {
        val form = flow.form(ask)
        for (question in form.questions)
            if (question.kind == QuestionForm.Kind.Freeform) form.write(question, "x") else form.choose(question, 0)
    }

    @Test
    fun `it opens once per request and closes when the request leaves`() {
        flow.sync(listOf(ask()))
        assertEquals("tu1", flow.presented)
        flow.dismiss()
        flow.sync(listOf(ask()))
        assertNull(flow.presented)
        flow.reopen(ask())
        assertEquals("tu1", flow.presented)
        flow.sync(emptyList())
        assertNull(flow.presented)
        flow.sync(listOf(ask("tu2")))
        assertEquals("tu2", flow.presented)
    }

    @Test
    fun `answers survive closing the sheet but not another request`() {
        flow.sync(listOf(ask()))
        val form = flow.form(ask())
        assertSame(form, flow.form(ask()))
        flow.sync(listOf(ask("tu2")))
        assertNotSame(form, flow.form(ask("tu2")))
        assertNotSame(form, flow.form(ask()))
    }

    @Test
    fun `three mixed answers are sent, and the outcome is reported`() = runTest {
        flow.sync(listOf(ask()))
        val form = flow.form(ask())
        form.choose(form.question("0"), 1)
        form.choose(form.question("1"), 2)
        form.choose(form.question("1"), 0)
        form.chooseOther(form.question("2"))
        form.write(form.question("2"), " Baz ")
        outcome = { AnswerOutcome.Mismatch }
        flow.submit(ask())
        val expected =
            listOf(
                RawAnswer("tu1", "0", listOf(1)),
                RawAnswer("tu1", "1", listOf(0, 2)),
                RawAnswer("tu1", "2", emptyList(), "Baz"),
            )
        assertEquals(listOf<List<RawAnswer>>(expected), sent)
        assertNull(flow.presented)
        assertEquals(Status("tu1", AnswerOutcome.Mismatch), flow.status)
        flow.clearStatus()
        assertNull(flow.status)
    }

    @Test
    fun `an incomplete form is not sent, and a new question clears an old failure`() = runTest {
        flow.sync(listOf(ask()))
        flow.submit(ask())
        assertEquals(Triple(0, null, "tu1"), Triple(sent.size, flow.status, flow.presented))
        fill(ask())
        outcome = { AnswerOutcome.Stale }
        flow.submit(ask())
        assertEquals(1 to Status("tu1", AnswerOutcome.Stale), sent.size to flow.status)
        flow.sync(emptyList())
        assertEquals(Status("tu1", AnswerOutcome.Stale), flow.status, "the notice outlives its question")
        flow.sync(listOf(ask("tu2")))
        assertNull(flow.status)
    }

    @Test
    fun `of several requests only the undelivered ones are offered again`() = runTest {
        val asks = listOf(ask("tu1"), codexAsk("call_1"))
        flow.sync(asks)
        assertEquals("tu1", flow.presented)
        flow.sync(asks + ask("tu3"))
        assertEquals("tu1", flow.presented, "a later request never swaps the open sheet")
        flow.dismiss()
        flow.reopen(asks[1])
        assertEquals("call_1", flow.presented)
        fill(asks[1])
        flow.submit(asks[1])
        assertEquals(listOf(asks[0]), flow.open(asks))
        flow.reopen(asks[1])
        assertNull(flow.presented)

        fill(asks[0])
        val form = flow.form(asks[0])
        outcome = { AnswerOutcome.Unverified }
        flow.submit(asks[0])
        assertEquals(listOf(asks[0]), flow.open(asks), "an unconfirmed answer can be sent again")
        assertEquals(AnswerOutcome.Unverified, flow.warning(asks[0]))
        flow.sync(asks)
        assertEquals(Status("tu1", AnswerOutcome.Unverified), flow.status)
        flow.reopen(asks[0])
        assertSame(form, flow.form(asks[0]))
    }

    @Test
    fun `a second answer neither unlocks nor hides the first one`() = runTest {
        val asks = listOf(ask("tu1"), codexAsk("call_1"))
        flow.sync(asks)
        asks.forEach(::fill)
        val held = CompletableDeferred<AnswerOutcome>()
        outcome = { if (it == "tu1") held.await() else AnswerOutcome.Delivered }
        val first = launch { flow.submit(asks[0]) }
        runCurrent()
        flow.submit(asks[1])
        assertTrue(flow.isSending("tu1"))
        assertEquals(emptyList(), flow.open(asks))
        assertEquals(Status("tu1", null), flow.status)
        // A second tap while the first answer is under way.
        flow.submit(asks[0])
        assertEquals(2, sent.size)
        held.complete(AnswerOutcome.Unverified)
        first.join()
        assertEquals(Status("tu1", AnswerOutcome.Unverified), flow.status)
        assertEquals(AnswerOutcome.Unverified to null, flow.warning(asks[0]) to flow.warning(asks[1]))
        assertEquals(listOf(asks[0]), flow.open(asks))
    }

    private val single = PendingAsk("tu1", listOf(question("Which mode?", "Fast", "Safe")))

    @Test
    fun `an option tapped in the list is sent once, and the chat doesn't ask again meanwhile`() = runTest {
        val held = CompletableDeferred<AnswerOutcome>()
        outcome = { held.await() }
        flow.prune(listOf(single))
        assertNull(flow.presented)
        launch { flow.choose(single, 1) }
        runCurrent()
        launch { flow.choose(single, 0) }
        runCurrent()
        assertEquals(listOf(listOf(RawAnswer("tu1", "0", listOf(1)))), sent)
        flow.sync(listOf(single))
        assertNull(flow.presented)
        held.complete(AnswerOutcome.Delivered)
        runCurrent()
        flow.choose(single, 0)
        assertEquals(1, sent.size)
        assertEquals(Status("tu1", AnswerOutcome.Delivered), flow.status)
    }

    @Test
    fun `an answer from the list that failed can be given again`() = runTest {
        outcome = { AnswerOutcome.Stale }
        flow.choose(single, 0)
        assertEquals(AnswerOutcome.Stale, flow.warning(single))
        flow.choose(single, 1)
        assertEquals(2, sent.size)
    }

    @Test
    fun `a sheet from the list stays with its request and never moves on to the next`() = runTest {
        val both = listOf(ask(), ask("tu2"))
        assertEquals("tu1", flow.stillOpen(both, "tu1")?.toolUseId)
        assertNull(flow.stillOpen(listOf(ask("tu2")), "tu1"), "answered elsewhere")
        fill(ask())
        flow.submit(ask())
        assertNull(flow.stillOpen(both, "tu1"), "answered here")
    }

    @Test
    fun `the chat still opens the sheet of what the list only showed`() {
        flow.prune(listOf(single))
        flow.form(single)
        flow.sync(listOf(single))
        assertEquals("tu1", flow.presented)
    }
}
