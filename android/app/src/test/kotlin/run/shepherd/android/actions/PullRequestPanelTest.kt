package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.merge.PrStep
import run.shepherd.android.merge.reviewers
import run.shepherd.android.server.ReviewerList
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

@OptIn(ExperimentalCoroutinesApi::class)
class PullRequestPanelTest {
    private val session = session().copy(branch = "work")
    private val none = git(PrState.none).copy(kind = ForgeKind.github)
    private val lost = words(R.string.android_plan_unconfirmed)

    private fun TestScope.bench(git: GitState? = openPr(), change: Bench.() -> Unit = {}) =
        Bench(this, situation(session)).apply {
            pr = PrSituation(this@PullRequestPanelTest.session, git)
            server.git = git
            server.reviewers = ReviewerList.Listed(reviewers("ada", "grace", "lin"))
            change()
        }

    private val Bench.panel
        get() = actions.panel

    private val Bench.said: Feedback?
        get() = actions.feedback

    private fun TestScope.does(bench: Bench, step: PullRequestPanel.() -> Unit): Bench {
        bench.panel.step()
        advanceUntilIdle()
        return bench
    }

    /** Every step, each through its sheet. */
    private val steps =
        mapOf<PrStep, TestScope.(Bench) -> Unit>(
            PrStep.Create to { bench -> does(bench) { create() } },
            PrStep.Draft to { bench -> does(bench) { setDraft(true) } },
            PrStep.Ready to { bench -> does(bench) { setDraft(false) } },
            PrStep.Close to { bench -> does(bench) { askToClose() }.also { does(it) { close() } } },
            PrStep.RequestReview to { bench -> does(bench) { askForReview() }.also { does(it) { requestReview() } } },
        )

    private val calls =
        mapOf(
            PrStep.Create to "open",
            PrStep.Draft to "draft true",
            PrStep.Ready to "draft false",
            PrStep.Close to "close",
            PrStep.RequestReview to "request 42 grace",
        )

    private fun git(step: PrStep) =
        when (step) {
            PrStep.Create -> none
            PrStep.Ready -> openPr().copy(isDraft = true)
            else -> openPr()
        }

    @Test
    fun `each step is one call and says what it did`() = runTest {
        val said =
            mapOf(
                PrStep.Create to words(R.string.android_pr_created),
                PrStep.Draft to words(R.string.prbadge_marked_draft),
                PrStep.Ready to words(R.string.prbadge_marked_ready),
                PrStep.Close to words(R.string.android_pr_closed),
                PrStep.RequestReview to words(R.string.prreview_success, "grace"),
            )
        for ((step, run) in steps) {
            val bench = bench(git(step))
            run(bench)
            assertEquals(listOf(calls[step]), bench.server.calls)
            assertEquals(Feedback(said.getValue(step), Feedback.Tone.Done), bench.said)
            assertNull(bench.actions.sheet)
            assertEquals(0, bench.reads)
        }
    }

    @Test
    fun `nothing is sent in another state, out of date or from a connected machine`() = runTest {
        for ((step, run) in steps) {
            val other = bench(if (step == PrStep.Create) openPr() else none)
            val old = bench(git(step)) { pr = pr?.copy(writable = false) }
            val mirrored = bench(git(step)) { pr = null }
            val branchless = bench(git(step)) { pr = pr?.copy(session = session()) }
            for (bench in listOf(other, old, mirrored, branchless)) {
                run(bench)
                assertEquals(emptyList(), bench.server.calls, "$step")
                assertNull(bench.actions.sheet)
            }
        }
    }

    @Test
    fun `one step at a time`() = runTest {
        val bench = bench()
        bench.server.hold = CompletableDeferred()
        bench.panel.setDraft(true)
        runCurrent()
        assertFalse(bench.panel.free)
        bench.panel.setDraft(true)
        bench.panel.askToClose()
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("draft true"), bench.server.calls)
        assertNull(bench.actions.sheet)
    }

    @Test
    fun `a refused and a lost step differ, and both read again`() = runTest {
        for ((step, run) in steps) {
            val answers = listOf(Written.Refused(null, "boom") to null, Written.Lost to lost)
            val texts =
                answers.map { (answer, text) ->
                    val bench = bench(git(step))
                    bench.server.stepped = answer
                    bench.server.closed = answer
                    run(bench)
                    assertEquals(1, bench.reads, "$step")
                    if (text != null) assertEquals(Feedback(text, Feedback.Tone.Warning), bench.said)
                    else assertEquals(Feedback.Tone.Failed, bench.said?.tone)
                    bench.said?.text
                }
            assertEquals(2, texts.distinct().size)
        }
    }

    @Test
    fun `a refusal says why`() = runTest {
        suspend fun said(step: PrStep, code: String?, reason: String = ""): Words? {
            val bench = bench(git(step))
            bench.server.stepped = Written.Refused(code, reason)
            steps.getValue(step)(bench)
            return bench.said?.text
        }
        val gate = words(R.string.prbadge_drafts_need_approvals_gate)
        val failed = R.string.native_detail_action_failed
        assertEquals(words(failed, Words.Plain("no commits to merge")), said(PrStep.Create, null, "no commits to merge"))
        assertEquals(words(failed, gate), said(PrStep.Create, "drafts_unsupported"))
        assertEquals(gate, said(PrStep.Draft, "drafts_unsupported"))
        assertEquals(words(R.string.prbadge_ready_needs_signoff), said(PrStep.Ready, "draft_awaiting_signoff"))
        assertEquals(words(R.string.prreview_error_forbidden), said(PrStep.RequestReview, "review_request_forbidden"))
        assertEquals(words(R.string.prreview_error_failed), said(PrStep.RequestReview, "review_request_failed"))
    }

    @Test
    fun `without a branch nothing is read until there is one`() = runTest {
        val bench = bench(null)
        does(bench) { read(session()) }
        does(bench) { read(session().copy(branch = "")) }
        assertEquals(0, bench.reads)
        assertNull(bench.panel.read)
        bench.server.git = none
        does(bench) { read(session) }
        assertEquals(1, bench.reads)
        assertEquals(PrRead.Read(none), bench.panel.read)
        assertEquals(listOf(PrStep.Create), bench.panel.offered)
    }

    @Test
    fun `the newest read counts, and a failed one is no answer`() = runTest {
        val answers = List(2) { CompletableDeferred<GitState?>() }
        var asked = 0
        val lane = ActionLane({ null }, {}, this)
        val panel = PullRequestPanel("s1", FakeActions(), lane, { null }) { answers[asked++].await() }
        panel.read(session)
        runCurrent()
        panel.read(session)
        runCurrent()
        answers[1].complete(openPr(2))
        answers[0].complete(openPr(1))
        advanceUntilIdle()
        assertEquals(PrRead.Read(openPr(2)), panel.read)
        assertFalse(panel.reading)

        val broken = PullRequestPanel("s1", FakeActions(), lane, { null }) { throw ServerProblemException(ServerProblem.Unreachable) }
        broken.read(session)
        advanceUntilIdle()
        assertEquals(PrRead.Failed, broken.read)
    }

    @Test
    fun `only the pull request that was asked about is closed`() = runTest {
        val bench = does(bench()) { askToClose() }
        assertEquals(ActionSheet.ClosePr, bench.actions.sheet)
        assertEquals(42, bench.panel.closing)
        assertTrue(bench.panel.canClose)
        bench.pr = bench.pr?.copy(git = openPr(43))
        does(bench) { close() }
        assertEquals(emptyList(), bench.server.calls)
    }

    @Test
    fun `a review is asked for only as long as it can be given`() = runTest {
        val bench = does(bench()) { askForReview() }
        assertEquals(ActionSheet.RequestReview, bench.actions.sheet)
        assertEquals("grace", bench.panel.reviewer)
        assertTrue(bench.panel.canRequest)
        // It became a draft after the list was read.
        bench.pr = bench.pr?.copy(git = openPr().copy(isDraft = true))
        assertTrue(bench.panel.draft)
        does(bench) { requestReview() }
        assertEquals(emptyList(), bench.server.calls)
        bench.pr = bench.pr?.copy(git = openPr(43))
        does(bench) { requestReview() }
        assertEquals(emptyList(), bench.server.calls, "the list belongs to another one")
        bench.pr = bench.pr?.copy(git = openPr())
        does(bench) { pick("lin") }
        does(bench) { requestReview() }
        assertEquals(listOf("request 42 lin"), bench.server.calls)
    }

    @Test
    fun `reviewers that can't be read can be read again`() = runTest {
        val bench = bench()
        bench.server.reviewers = null
        does(bench) { askForReview() }
        assertTrue(bench.panel.reviewersFailed)
        assertFalse(bench.panel.canRequest)
        bench.server.reviewers = ReviewerList.Refused("review_request_stale")
        does(bench) { readReviewers() }
        assertFalse(bench.panel.reviewersFailed)
        assertFalse(bench.panel.canRequest)
        assertEquals(R.string.prreview_error_stale, PullRequestPanel.reviewRefusal("review_request_stale"))
    }
}
