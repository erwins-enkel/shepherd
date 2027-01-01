package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.PrReviewTrigger
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.merge.NextStep
import run.shepherd.android.merge.comment
import run.shepherd.android.server.HEAD_MOVED
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.Written

@OptIn(ExperimentalCoroutinesApi::class)
class PrFollowUpTest {
    private val red = PrSituation(session(), openPr().copy(checks = ChecksState.failure))

    private fun TestScope.bench(at: PrSituation = red) = Bench(this).apply { pr = at }

    private val Bench.followUp
        get() = actions.followUp

    private val Bench.said: Words?
        get() = actions.feedback?.text

    @Test
    fun `the next step is sent once`() = runTest {
        val bench = bench()
        bench.followUp.sendStep(autopilot = false)
        runCurrent()
        bench.followUp.sendStep(autopilot = false)
        runCurrent()
        assertTrue(bench.followUp.stepSent)
        assertTrue(bench.steers.single().startsWith("Shepherd: CI is failing on PR #42"))
        advanceUntilIdle()
        assertFalse(bench.followUp.stepSent)
    }

    @Test
    fun `a step that isn't the operator's, or can't be taken, sends nothing`() = runTest {
        for (at in
            listOf(
                red.copy(alive = false),
                red.copy(reviewing = true),
                red.copy(prompting = true),
                red.copy(promptKnown = false),
                red.copy(reviewKnown = false),
                red.copy(writable = false),
                red.copy(git = openPr()),
            )) {
            val bench = bench(at)
            bench.followUp.sendStep(autopilot = false)
            advanceUntilIdle()
            assertEquals(emptyList(), bench.steers)
        }
        val bench = bench()
        bench.followUp.sendStep(autopilot = true)
        advanceUntilIdle()
        assertEquals(emptyList(), bench.steers)
    }

    @Test
    fun `an open question locks only what is typed`() = runTest {
        val bench = bench()
        val locked = NextStep.Mode.Locked to words(R.string.android_plan_steer_waiting)
        assertEquals(locked, bench.followUp.nextStep(red.copy(prompting = true), false)?.let { it.mode to it.reason })
        val ready = red.copy(git = openPr(), prompting = true)
        assertEquals(NextStep.Mode.Button, bench.followUp.nextStep(ready, false)?.mode)
    }

    @Test
    fun `a step that wasn't taken says so`() = runTest {
        for ((problem, text) in
            listOf(
                SendProblem.NotReached to words(R.string.android_merge_step_not_sent),
                SendProblem.NotSubmitted to words(R.string.android_chat_not_submitted),
                SendProblem.Unconfirmed to words(R.string.android_chat_unconfirmed),
                SendProblem.Refused("no") to words(R.string.native_actions_failed, "no"),
                SendProblem.Server(ServerProblem.Unreachable) to
                    words(R.string.native_actions_failed, words(R.string.native_error_offline)),
            )) {
            val bench = bench().apply { steered = problem }
            bench.followUp.sendStep(autopilot = false)
            advanceUntilIdle()
            assertEquals(text, bench.said)
            assertFalse(bench.followUp.stepSent)
        }
    }

    @Test
    fun `only a review that started counts`() = runTest {
        fun after(status: PrReviewTrigger): Words? {
            val bench = bench().apply { server.reviewed = Written.Done(status) }
            bench.followUp.review()
            advanceUntilIdle()
            return bench.said
        }
        assertNull(after(PrReviewTrigger.started))
        assertEquals(words(R.string.gitrail_review_skipped), after(PrReviewTrigger.skipped))
        assertEquals(words(R.string.gitrail_review_failed), after(PrReviewTrigger.error))
        assertEquals(words(R.string.gitrail_review_failed), after(PrReviewTrigger.unknown_default_open_api))
    }

    private val commented = red.copy(comments = listOf(comment("a"), comment("b")))

    @Test
    fun `comments are in unless they were left out, new ones too`() = runTest {
        val bench = bench(commented)
        bench.followUp.openComments()
        bench.followUp.include("a", false)
        bench.pr = commented.copy(comments = commented.comments + comment("c"))
        assertEquals(listOf("b", "c"), bench.followUp.included)
        bench.followUp.sendComments()
        advanceUntilIdle()
        assertEquals(listOf("send b,c"), bench.server.calls)
        // They go when the server says so.
        assertEquals(ActionSheet.Comments, bench.actions.sheet)
        bench.followUp.include("a", true)
        bench.followUp.dismissComments()
        advanceUntilIdle()
        assertEquals("dismiss a,b,c", bench.server.calls.last())
    }

    @Test
    fun `many comments go in batches, and a refused one ends it`() = runTest {
        val many = red.copy(comments = List(450) { comment("$it") })
        val bench = bench(many)
        bench.followUp.openComments()
        bench.followUp.dismissComments()
        advanceUntilIdle()
        assertEquals(listOf(200, 200, 50), bench.server.calls.map { it.split(",").size })
        val refused = bench(many).apply { server.plain = Written.Refused("busy") }
        refused.followUp.sendComments()
        advanceUntilIdle()
        assertEquals(1, refused.server.calls.size)
        assertEquals(words(R.string.reviewfeedback_refused_busy), refused.said)
    }

    @Test
    fun `nothing is sent without a comment or a current list`() = runTest {
        for (at in listOf(red, commented.copy(writable = false))) {
            val bench = bench(at)
            bench.followUp.sendComments()
            bench.followUp.dismissComments()
            advanceUntilIdle()
            assertEquals(emptyList(), bench.server.calls)
        }
    }

    @Test
    fun `a sign-off is for the head whose files were shown`() = runTest {
        val bench = bench()
        bench.followUp.signOff("old")
        advanceUntilIdle()
        assertEquals(listOf("sign off old"), bench.server.calls)
        assertNull(bench.said)
        bench.server.plain = Written.Refused(HEAD_MOVED, "x")
        bench.followUp.signOff("old")
        advanceUntilIdle()
        assertEquals(words(R.string.automergebanner_protected_paths_moved), bench.said)
        bench.server.plain = Written.Refused("insufficient_scope", "no")
        bench.followUp.signOff("old")
        advanceUntilIdle()
        assertEquals(words(R.string.automergebanner_protected_paths_failed, "no"), bench.said)
    }

    @Test
    fun `steps are acknowledged while some are due, and ticked after the merge`() = runTest {
        val bench = bench()
        bench.followUp.acknowledgeSteps()
        advanceUntilIdle()
        assertEquals(emptyList(), bench.server.calls)
        bench.pr = red.copy(session = session().copy(manualSteps = listOf(mapOf("text" to JsonPrimitive("x")))))
        bench.followUp.acknowledgeSteps()
        advanceUntilIdle()
        bench.followUp.tick("one", true)
        advanceUntilIdle()
        assertEquals(listOf("acknowledge", "tick one true"), bench.server.calls)
        assertEquals(1, bench.refreshes)
    }
}
