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
import run.shepherd.android.api.models.PlanGateDecisionDelivery
import run.shepherd.android.api.models.PlanGateManualDelivery
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.api.models.VisualBlockQuestionForm
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.plan.PlanAnswers.Status
import run.shepherd.android.plan.SessionPlan.Action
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
    fun `a pending delivery follows the gate`() = runTest {
        val desk = desk()
        desk.server.answers = Written.Done(undelivered.copy(deliveryPending = true))
        desk.fill()
        desk.send()
        runCurrent()
        val pending = answered(*FORM_KEYS.toTypedArray()).gate!!
        assertEquals(Status.Pending, desk.status(pending))
        val manual = pending.copy(manualDelivery = PlanGateManualDelivery("d", "t", "m"))
        assertEquals(Status.Undelivered, desk.status(manual), "the server gave up on it")
        val uncertain = PlanGateDecisionDelivery("d", "t", PlanGateDecisionDelivery.Status.uncertain)
        assertEquals(Status.Undelivered, desk.status(pending.copy(decisionDelivery = uncertain)))
        assertEquals(Status.Delivered, desk.status(pending.copy(round = pending.round + 1)), "the planner's receipt")
        assertEquals(Status.Recorded, desk.status(pending.copy(round = 2, updatedAt = 9)), "another verdict")
        assertEquals(Status.Recorded, desk.status(pending.copy(dismissed = true)))
        for (gate in listOf(manual, pending.copy(round = 2), pending.copy(dismissed = true)))
            assertFalse(desk.answers.canSend(block, desk.now.copy(gate = gate)))
    }

    @Test
    fun `a confirmed delivery stays delivered`() = runTest {
        val desk = desk()
        desk.fill()
        desk.send()
        runCurrent()
        val other = asking.gate!!.copy(manualDelivery = PlanGateManualDelivery("d", "t", "m"))
        assertEquals(Status.Delivered, desk.status(other), "that is another form's")
    }

    /** `testAnswersUseSharedPayloadProgressAndPreventDuplicateOrConcurrentActions` */
    @Test
    fun `while answers are sent or checked nothing else is`() = runTest {
        val desk = desk()
        desk.plan.load()
        runCurrent()
        desk.fill()
        desk.server.hold = CompletableDeferred()
        desk.server.answers = Written.Lost
        desk.send()
        runCurrent()
        assertFalse(desk.plan.canAct(desk.now, Action.Go))
        desk.plan.askGo(desk.shown)
        desk.plan.confirmGo()
        desk.plan.review()
        runCurrent()
        assertEquals(listOf("answer"), desk.server.calls)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertTrue(desk.plan.canAct(desk.now, Action.Go))
    }

    @Test
    fun `no answer overtakes go, nor follows it before the list knows`() = runTest {
        val desk = desk()
        desk.plan.load()
        runCurrent()
        desk.fill()
        desk.answers.ask(block)
        desk.server.hold = CompletableDeferred()
        desk.plan.askGo(desk.shown)
        desk.plan.confirmGo()
        desk.answers.confirm()
        assertFalse(desk.answers.editable(block, desk.now))
        desk.server.hold!!.complete(Unit)
        runCurrent()
        desk.send()
        runCurrent()
        assertEquals(listOf("go reviewed"), desk.server.calls)
    }

    /** `testQuotaProgressLocksFormsAndLateBackgroundCompletionIsIgnored` */
    @Test
    fun `resuming locks the form and the steer, and the findings go out once`() = runTest {
        val desk = desk(PlanSituation(planning(), STALLED.copy(blocks = listOf(formJson()))))
        desk.fill()
        desk.steer.prepare("Fix it")
        desk.server.hold = CompletableDeferred()
        desk.plan.resolveStall(resume = true)
        desk.send()
        desk.steer.send()
        runCurrent()
        assertEquals(listOf("resume"), desk.server.calls)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        desk.steer.send()
        desk.plan.resolveStall(resume = true)
        runCurrent()
        assertEquals(listOf("resume"), desk.server.calls, "the list still shows the stall")
        desk.change(desk.now.copy(gate = desk.now.gate!!.copy(round = 0)))
        assertTrue(desk.answers.canSend(block, desk.now))
    }

    @Test
    fun `while the findings are sent the stall can't be resumed`() = runTest {
        val desk = desk(PlanSituation(planning(), STALLED.copy(blocks = listOf(formJson()))))
        desk.fill()
        desk.steer.prepare("Fix it")
        desk.server.hold = CompletableDeferred()
        desk.steer.send()
        desk.plan.resolveStall(resume = true)
        desk.plan.review()
        desk.send()
        runCurrent()
        assertEquals(listOf("reply Fix it"), desk.server.calls)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertTrue(desk.plan.canAct(desk.now, Action.Review))
    }

    @Test
    fun `a review that just started locks the form`() = runTest {
        val desk = desk(PlanSituation(planning(), STALLED.copy(blocks = listOf(formJson()))))
        desk.fill()
        desk.plan.review()
        runCurrent()
        desk.send()
        runCurrent()
        assertEquals(listOf("review"), desk.server.calls)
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
                stalled.copy(promptKnown = false),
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
