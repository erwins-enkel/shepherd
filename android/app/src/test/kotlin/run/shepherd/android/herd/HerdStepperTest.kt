package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.StepperSegment.Mark
import run.shepherd.android.herd.StepperSegment.State

/** The cases of `HerdStepperTests.swift`. */
class HerdStepperTest {
    private val open = git().copy(headSha = "x", mergeable = true)

    private fun stepper(
        phase: Session.PlanPhase? = Session.PlanPhase.executing,
        git: GitState? = null,
        verdict: ReviewVerdict? = null,
        reviewing: Boolean = false,
    ) = HerdStepper(HerdClassifier.deriveStage(session().copy(planPhase = phase), git, verdict, reviewing))

    private fun HerdStepper.states() = segments.map { it.state }

    private fun HerdStepper.marks() = segments.map { it.mark }

    @Test
    fun `a prompt starts at planning or implementing`() {
        val planning = stepper(Session.PlanPhase.planning)
        assertEquals(StepperStage.entries, planning.segments.map { it.stage })
        assertEquals(listOf(State.Active) + List(4) { State.Pending }, planning.states())
        assertEquals(listOf(State.Done, State.Active) + List(3) { State.Pending }, stepper().states())
        assertTrue(planning.marks().all { it == null })
    }

    @Test
    fun `pending CI colours only its own step`() {
        val model = stepper(git = open.copy(checks = ChecksState.pending))
        assertEquals(listOf(State.Done, State.Done, State.Active, State.Pending, State.Pending), model.states())
        assertEquals(listOf(null, null, Mark.CiPending, null, null), model.marks())
        assertEquals(Tint.Amber, model.segments[2].tint)
        assertTrue(words(R.string.activity_ci_status, words(R.string.activity_ci_pending)) in model.description)
    }

    @Test
    fun `requested changes stand out by shape and text too`() {
        val model = stepper(git = open, verdict = verdict())
        assertEquals(listOf(null, null, Mark.CiSuccess, Mark.Changes, null), model.marks())
        val review = model.segments[3]
        assertEquals(State.Active, review.state)
        assertTrue(review.needsAttention && review.outlined)
        assertFalse(model.segments[2].needsAttention)
        assertEquals(Tint.Red, review.tint)
        assertTrue(words(R.string.activity_review_status, words(R.string.activity_review_changes)) in model.description)
    }

    @Test
    fun `failed CI stands out the same way`() {
        val pr = stepper(git = open.copy(checks = ChecksState.failure)).segments[2]
        assertEquals(Mark.CiFailure, pr.mark)
        assertTrue(pr.needsAttention && pr.outlined)
        assertEquals(Tint.Red, pr.tint)
    }

    @Test
    fun `approved and green is ready`() {
        val model = stepper(git = open.copy(latestReview = review(PrReviewState.approved)))
        assertEquals(List(4) { State.Done } + State.Active, model.states())
        assertEquals(listOf(null, null, Mark.CiSuccess, Mark.Approved, null), model.marks())
        assertEquals(Tint.Green, model.segments[3].tint)
    }

    @Test
    fun `merged and closed replace the steps`() {
        for ((state, text) in
            listOf(PrState.merged to R.string.activity_merged, PrState.closed to R.string.activity_closed)) {
            val model = stepper(git = git(state))
            assertTrue(model.segments.isEmpty())
            assertEquals(listOf(words(text)), model.description)
        }
    }

    @Test
    fun `without a plan the first step is hollow`() {
        val model = stepper(phase = null)
        assertEquals(listOf(State.Skipped, State.Active) + List(3) { State.Pending }, model.states())
        assertTrue(model.segments[0].hollow && model.segments[0].outlined)
    }

    @Test
    fun `a running review is amber, not green`() {
        val review = stepper(git = open, reviewing = true).segments[3]
        assertEquals(State.Active, review.state)
        assertEquals(Mark.Reviewing, review.mark)
        assertEquals(Tint.Amber, review.tint)
        assertFalse(review.outlined)
    }

    @Test
    fun `missing and failed reviews stay plain`() {
        for (review in listOf(StepperReview.None, StepperReview.Error)) {
            val model = HerdStepper(StepperInfo(StepperStage.Review, ChecksState.none, null, review, false))
            assertTrue(model.marks().all { it == null })
            assertEquals(
                listOf(words(R.string.activity_progress, words(R.string.activity_stage_review))),
                model.description,
            )
        }
    }

    @Test
    fun `steps not reached yet stay plain`() {
        val info = StepperInfo(StepperStage.Implementing, ChecksState.failure, null, StepperReview.Changes, false)
        val model = HerdStepper(info)
        assertTrue(model.segments.all { it.mark == null && !it.outlined })
        assertEquals(1, model.description.size)
    }
}
