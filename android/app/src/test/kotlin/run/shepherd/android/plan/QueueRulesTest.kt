package run.shepherd.android.plan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.BuildStepStatus.active
import run.shepherd.android.api.models.BuildStepStatus.done
import run.shepherd.android.api.models.BuildStepStatus.pending
import run.shepherd.android.api.models.BuildStepStatus.skipped
import run.shepherd.android.api.models.BuildStepStatus.unknown_default_open_api
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.words

/** The rules in `IOSBuildQueueTests.swift` and `MergeRules.swift`. */
class QueueRulesTest {
    private fun QueueRules.actionable() = canApprove || canStart

    @Test
    fun `the active step is named, else the first open one`() {
        assertEquals("step0", QueueRules(queue()).focus?.id)
        assertEquals("step1", QueueRules(queue(pending, active)).focus?.id)
        assertNull(QueueRules(queue(skipped, done)).focus)
        assertFalse(QueueRules(queue(*emptyArray())).let { it.actionable() || it.canEdit })
    }

    @Test
    fun `nothing can be done read-only, archived or while the plan decides`() {
        assertTrue(QueueRules(queue()).run { canApprove && canEdit && writes })
        assertFalse(QueueRules(queue(), writable = false).run { actionable() || canEdit || writes })
        assertFalse(QueueRules(queue(), SessionStatus.archived).actionable())
        val review = QueueRules(queue(), planning = true, reviewBlocked = true)
        assertFalse(review.actionable())
        assertEquals(R.string.buildqueue_plan_review_hint, review.reviewNote)
        assertEquals(R.string.buildqueue_plan_reviewing, review.copy(reviewing = true).reviewNote)
        assertTrue(QueueRules(queue(), planning = true).run { canApprove && reviewNote == null })
        assertTrue(QueueRules(queue(), reviewBlocked = true).canApprove, "after planning the gate no longer matters")
    }

    @Test
    fun `a status from a newer server is never written back`() {
        val rules = QueueRules(queue(unknown_default_open_api, pending))
        assertFalse(rules.writes)
        assertNull(QueueRules.inputs(rules.queue.steps))
        assertEquals(listOf("step0", "step1"), assertNotNull(QueueRules.inputs(queue().steps)).map { it.id })
    }

    @Test
    fun `an approved queue can be started until it begins or everything is settled`() {
        assertTrue(QueueRules(queue(approved = true)).run { canStart && !canApprove && !canEdit })
        assertTrue(QueueRules(queue(skipped, pending, approved = true)).canStart)
        for (begun in listOf(queue(active, pending, approved = true), queue(done, skipped, approved = true)))
            assertFalse(QueueRules(begun).actionable())
        assertFalse(QueueRules(queue(approved = true), SessionStatus.running).canStart)
    }

    @Test
    fun `the chip tells approval and progress`() {
        assertEquals(listOf(words(R.string.buildqueue_awaiting_chip)), QueueRules(queue()).chip)
        val auto = QueueRules(queue(active, pending, approved = true).copy(approvalKind = "auto"))
        assertEquals(listOf(words(R.string.buildqueue_approval_auto), words(R.string.buildqueue_run_running)), auto.chip)
        assertEquals(words(R.string.buildqueue_run_queued), QueueRules(queue(approved = true)).chip.last())
        val over = QueueRules(queue(done, skipped, approved = true))
        assertEquals(2 to words(R.string.buildqueue_run_done), over.resolved to over.chip.last())
    }

    @Test
    fun `a gate or a running review keeps the queue closed while planning`() {
        fun rules(gate: PlanGate? = null, reviewer: Reviewer? = null) =
            QueueRules.of(PlanSituation(planning(), gate, reviewer), queue())
        assertTrue(rules().canApprove)
        assertFalse(rules(gate()).canApprove)
        assertFalse(rules(reviewer = Reviewer()).canApprove)
    }

    @Test
    fun `titles and details have limits`() {
        assertFalse(QueueRules.valid("  ", ""))
        assertTrue(QueueRules.valid("  A step  ", "d".repeat(4000)))
        assertTrue(QueueRules.valid("t".repeat(200), ""))
        assertFalse(QueueRules.valid("t".repeat(201), ""))
        assertFalse(QueueRules.valid("Step", "d".repeat(4001)))
    }

    @Test
    fun `a step moves by one place and never out of the list`() {
        val steps = queue(pending, pending, pending).steps
        fun moved(id: String, by: Int) = QueueRules.moved(steps, id, by).map { it.id }
        assertEquals(listOf("step1", "step0", "step2"), moved("step0", 1))
        assertEquals(listOf("step0", "step2", "step1"), moved("step2", -1))
        assertEquals(steps.map { it.id }, moved("step0", -1))
        assertEquals(steps.map { it.id }, moved("gone", 1))
    }
}
