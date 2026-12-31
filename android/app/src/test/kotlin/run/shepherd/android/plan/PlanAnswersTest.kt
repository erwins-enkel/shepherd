package run.shepherd.android.plan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.AnswerPlanQuestionsResult
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PlanGateManualDelivery
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.api.models.VisualBlockQuestionForm
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.plan.PlanAnswers.Status
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.Written
import run.shepherd.android.server.decode

/** The plan cases of `QuestionFormCoreTests.swift` and `IOSPlanTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class PlanAnswersTest {
    private val block = decode<VisualBlockQuestionForm>(formJson())
    private val asking = PlanSituation(planning(), gate(blocks = listOf(formJson())))
    private val undelivered = AnswerPlanQuestionsResult(ok = true, delivered = false)

    private fun answered(vararg keys: String) = asking.copy(gate = asking.gate!!.copy(answeredQuestionKeys = keys.toList()))

    private fun TestScope.desk(now: PlanSituation = asking) = Desk(backgroundScope, now)

    private fun Desk.fill() {
        val form = answers.form(block, now.gate)
        for (question in form.questions)
            when (question.id) {
                "scope" -> form.choose(question, 0)
                "note" -> form.write(question, "  keep it small ")
            }
    }

    private fun Desk.send() {
        answers.ask(block)
        answers.confirm()
    }

    private fun Desk.status(gate: PlanGate? = now.gate) = answers.status(block, gate)

    @Test
    fun `answers go out once, after a confirmation`() = runTest {
        val desk = desk()
        desk.answers.ask(block)
        assertNull(desk.answers.confirming, "not every question is answered")
        desk.fill()
        desk.answers.ask(block)
        assertEquals(block, desk.answers.confirming)
        assertEquals(emptyList(), desk.server.calls)
        desk.server.hold = CompletableDeferred()
        desk.answers.confirm()
        desk.answers.confirm()
        desk.send()
        runCurrent()
        assertEquals(Status.Sending, desk.status())
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertEquals(Status.Delivered, desk.status())
        desk.send()
        runCurrent()
        val sent =
            listOf(
                RawAnswer(FORM_ID, "scope", listOf(0)),
                // Choosing nothing is the answer "none".
                RawAnswer(FORM_ID, "checks", emptyList()),
                RawAnswer(FORM_ID, "note", text = "  keep it small "),
            )
        assertEquals(listOf(sent), desk.server.sentAnswers)
    }

    @Test
    fun `a recorded but undelivered answer says so and is never sent again`() = runTest {
        for ((result, status) in
            listOf(undelivered to Status.Undelivered, undelivered.copy(deliveryPending = true) to Status.Pending)) {
            val desk = desk()
            desk.server.answers = Written.Done(result)
            desk.fill()
            desk.send()
            runCurrent()
            assertEquals(status, desk.status())
            assertEquals(status, desk.status(answered(*FORM_KEYS.toTypedArray()).gate), "the list may know it by now")
            desk.send()
            desk.answers.checkAgain(block)
            runCurrent()
            assertEquals(listOf("answer"), desk.server.calls)
        }
    }

    @Test
    fun `a refused or unsent answer keeps the draft and can be sent again`() = runTest {
        val desk = desk()
        desk.fill()
        for (result in listOf(Written.Refused(null), Written.Offline)) {
            desk.server.answers = result
            desk.send()
            runCurrent()
            assertEquals(Status.Failed, desk.status())
            assertTrue(desk.answers.canSend(block, desk.now))
        }
        assertEquals(2, desk.server.calls.size)
    }

    @Test
    fun `after a lost answer the server is asked before anything is sent again`() = runTest {
        val desk = desk()
        desk.server.answers = Written.Lost
        desk.server.unreachable = true
        desk.fill()
        desk.send()
        runCurrent()
        assertEquals(Status.Unconfirmed, desk.status())
        assertFalse(desk.answers.canSend(block, desk.now))
        desk.send()
        runCurrent()
        assertEquals(1, desk.server.calls.size)

        desk.server.unreachable = false
        desk.server.gates = mapOf("s1" to answered(*FORM_KEYS.toTypedArray()).gate!!)
        desk.answers.checkAgain(block)
        runCurrent()
        assertEquals(Status.Recorded, desk.status())
        assertFalse(desk.answers.canSend(block, desk.now))
    }

    @Test
    fun `a lost answer that wasn't recorded opens the form again`() = runTest {
        val desk = desk()
        desk.server.answers = Written.Lost
        desk.server.gates = mapOf("s1" to asking.gate!!)
        desk.fill()
        desk.send()
        runCurrent()
        assertEquals(Status.Failed, desk.status())
        assertTrue(desk.answers.canSend(block, desk.now), "with the answers kept")
    }

    @Test
    fun `answers that were there before are read-only and claim no delivery`() = runTest {
        val desk = desk(answered(*FORM_KEYS.toTypedArray()))
        assertEquals(Status.Recorded, desk.status())
        val manual = desk.now.gate!!.copy(manualDelivery = PlanGateManualDelivery("d", "t", "m"))
        assertEquals(Status.Undelivered, desk.status(manual))
        assertFalse(desk.answers.canSend(block, desk.now))
    }

    @Test
    fun `only the open questions of a partly answered form are sent`() = runTest {
        val desk = desk(answered(FORM_KEYS[0], FORM_KEYS[1]))
        assertEquals(listOf("note"), desk.answers.form(block, desk.now.gate).questions.map { it.id })
        desk.fill()
        desk.server.answers = Written.Lost
        desk.server.gates = mapOf("s1" to desk.now.gate!!)
        desk.send()
        runCurrent()
        assertEquals(listOf("note"), desk.server.sentAnswers.single().map { it.questionId })
        assertEquals(Status.Failed, desk.status(), "the older answers don't prove this one")
    }

    @Test
    fun `a form without a versioned id is for the terminal`() = runTest {
        val old = decode<VisualBlockQuestionForm>(formJson("scope-form"))
        val desk = desk(PlanSituation(planning(), gate(blocks = listOf(formJson("scope-form")))))
        assertEquals(Status.Legacy, desk.answers.status(old, desk.now.gate))
        assertFalse(desk.answers.canSend(old, desk.now))
    }

    @Test
    fun `nothing is sent for another plan, during a review, after planning or offline`() = runTest {
        for (now in
            listOf(
                asking.copy(gate = gate()),
                asking.copy(reviewer = Reviewer()),
                asking.copy(session = run.shepherd.android.herd.session()),
                asking.copy(writable = false),
            )) {
            val desk = desk()
            desk.fill()
            desk.answers.ask(block)
            desk.now = now
            desk.answers.confirm()
            runCurrent()
            assertEquals(emptyList(), desk.server.calls)
        }
    }

    @Test
    fun `the findings are sent once per verdict`() = runTest {
        val desk = desk(PlanSituation(planning(), STALLED))
        desk.steer.prepare("Fix it")
        desk.steer.edit("Fix it soon")
        desk.steer.prepare("Fix it")
        assertEquals("Fix it soon", desk.steer.draft, "the draft is kept")
        desk.server.steer = SendProblem.NotReached
        desk.steer.send()
        desk.steer.send()
        runCurrent()
        assertEquals(SendProblem.NotReached, desk.steer.problem)
        assertEquals("Fix it soon", desk.steer.draft)
        desk.server.steer = null
        desk.steer.send()
        runCurrent()
        assertTrue(desk.steer.sent(desk.now))
        desk.steer.prepare("Again")
        assertNull(desk.steer.draft)
        assertEquals(listOf("reply Fix it soon", "reply Fix it soon"), desk.server.calls)
        desk.now = PlanSituation(planning(), STALLED.copy(planHash = "second"))
        desk.steer.prepare("Again")
        assertTrue(desk.steer.canSend(desk.now))
    }

    @Test
    fun `no findings are sent into an open prompt, a running agent or a stale list`() = runTest {
        val stalled = PlanSituation(planning(), STALLED)
        val desk = desk(stalled)
        desk.steer.prepare("Fix it")
        assertTrue(desk.steer.canSend(stalled))
        for (now in
            listOf(
                stalled.copy(prompting = true),
                stalled.copy(writable = false),
                stalled.copy(reviewer = Reviewer()),
                stalled.copy(session = planning(run.shepherd.android.api.models.SessionStatus.running)),
            )) {
            desk.now = now
            desk.steer.send()
        }
        runCurrent()
        assertEquals(emptyList(), desk.server.calls)
    }
}
