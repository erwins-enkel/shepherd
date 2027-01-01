package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.server.MergeStep
import run.shepherd.android.server.Written

/** The merge cases of `MergeModelTests.swift` and `IOSSessionActionsTests.swift`, and what must never be merged. */
@OptIn(ExperimentalCoroutinesApi::class)
class PrMergeTest {
    private val shown = openPr().copy(baseRefName = "main")
    private val gate = MergeResponsibility(PrHandoff.merger, "other")
    private val changed = words(R.string.android_merge_changed)

    private fun pr(git: GitState = shown) = PrSituation(session().copy(readyToMerge = true), git)

    private fun TestScope.bench(git: GitState = shown, change: Bench.() -> Unit = {}) =
        Bench(this).apply {
            pr = pr(git)
            server.git = git
            change()
        }

    private val Bench.merge
        get() = actions.merge

    private val Bench.said: Words?
        get() = actions.feedback?.text

    private fun TestScope.hold(bench: Bench, meanwhile: () -> Unit = {}) {
        bench.merge.press()
        meanwhile()
        bench.merge.held()
        advanceUntilIdle()
    }

    private fun TestScope.asked(git: GitState = shown, change: Bench.() -> Unit = {}) =
        bench(git, change).apply {
            merge.ask()
            advanceUntilIdle()
        }

    private fun TestScope.confirm(bench: Bench) {
        bench.merge.confirm()
        advanceUntilIdle()
    }

    @Test
    fun `a hold merges what was shown`() = runTest {
        val bench = bench()
        assertTrue(bench.merge.canHold)
        hold(bench)
        assertEquals(listOf(MergeConfirmation("head", "main")), bench.server.merges)
        assertEquals(listOf<Pair<MergeMethod?, Boolean>>(null to true), bench.server.choices)
        assertEquals(words(R.string.prbadge_merged_toast, 42), bench.said)
        assertNull(bench.actions.departure)
    }

    /** What may differ between the look and the merge. */
    private val drifts =
        listOf(
            shown.copy(headSha = "new"),
            shown.copy(baseRefName = "release"),
            shown.copy(number = 43),
            shown.copy(mergeGate = gate),
            shown.copy(state = PrState.closed),
            shown.copy(state = PrState.merged),
        )

    @Test
    fun `nothing is merged when the list changed during the hold`() = runTest {
        for (drift in drifts) {
            val bench = bench()
            hold(bench) { bench.pr = pr(drift) }
            assertEquals(emptyList(), bench.server.calls, "$drift")
            assertEquals(changed, bench.said)
        }
    }

    @Test
    fun `nothing is merged when the server knows better than the list`() = runTest {
        for (drift in drifts) {
            val held = bench { server.git = drift }
            hold(held)
            val confirmed = asked()
            confirmed.server.git = drift
            confirm(confirmed)
            for (bench in listOf(held, confirmed)) {
                assertEquals(emptyList(), bench.server.calls, "$drift")
                assertEquals(changed, bench.said)
                assertEquals(1, bench.refreshes)
            }
        }
    }

    @Test
    fun `checks that aren't green any more stop a merge on its way`() = runTest {
        for ((checks, kind) in
            listOf(
                ChecksState.failure to MergeKind.CiFailed,
                ChecksState.pending to MergeKind.CiRunning,
                ChecksState.none to MergeKind.NoChecks,
            )) {
            val bad = shown.copy(checks = checks)
            val late = bench { server.git = bad }
            hold(late)
            val during = bench()
            hold(during) { during.pr = pr(bad) }
            for (bench in listOf(late, during)) {
                assertEquals(emptyList(), bench.server.calls)
                assertEquals(MergeRowRules.blockedText(kind), bench.said)
            }
            assertFalse(bench(bad).merge.canHold)
            // The sheet doesn't get around it.
            assertNull(asked(bad).actions.sheet)
        }
    }

    @Test
    fun `nothing is merged without a fresh look at it`() = runTest {
        val bench = bench { server.gitFails = true }
        hold(bench)
        assertEquals(emptyList(), bench.server.calls)
        assertEquals(words(R.string.native_merge_load_failed), bench.said)
    }

    @Test
    fun `a merge needs a current list, a ready session and a quiet critic`() = runTest {
        val at = pr()
        for (locked in
            listOf(
                at.copy(writable = false),
                at.copy(session = session()),
                at.copy(reviewing = true),
                at.copy(merging = true),
                at.copy(git = null),
            )) {
            val bench = bench { pr = locked }
            assertFalse(bench.merge.canHold)
            bench.merge.ask()
            assertNull(bench.actions.sheet)
            val late = bench()
            hold(late) { late.pr = locked }
            assertEquals(emptyList(), late.server.calls)
            assertNotNull(late.said)
        }
    }

    @Test
    fun `someone else's merge is never held, and the sheet confirms the takeover`() = runTest {
        val theirs = shown.copy(mergeGate = gate)
        val bench = bench(theirs)
        assertFalse(bench.merge.canHold)
        hold(bench)
        assertEquals(emptyList(), bench.server.calls)
        assertEquals(ActionSheet.Merge, bench.actions.sheet)
        confirm(bench)
        val confirmed = bench.server.merges.single()
        assertEquals(MergeConfirmation.Handoff.merger to "other", confirmed.handoff to confirmed.handoffWho)
    }

    @Test
    fun `a responsibility this version doesn't know can't be confirmed`() = runTest {
        val bench = bench(shown.copy(mergeGate = MergeResponsibility(PrHandoff.unknown_default_open_api, "x")))
        assertFalse(bench.merge.free)
        assertEquals(words(R.string.android_merge_unknown_gate), bench.merge.lock(bench.server.git!!, bench.pr!!))
    }

    @Test
    fun `the sheet shows what was just read, and takes a tap only after a moment`() = runTest {
        // The card was behind.
        val bench = bench { server.git = shown.copy(headSha = "new") }
        bench.merge.ask()
        assertEquals(ActionSheet.Merge, bench.actions.sheet)
        assertTrue(bench.merge.reading)
        runCurrent()
        assertEquals("new", bench.merge.candidate?.headSha)
        advanceTimeBy(349)
        assertFalse(bench.merge.canConfirm)
        bench.merge.confirm()
        advanceTimeBy(2)
        assertTrue(bench.merge.canConfirm)
        bench.merge.method = MergeMethod.squash
        bench.merge.deleteBranch = false
        confirm(bench)
        assertEquals("new", bench.server.merges.single().headSha)
        assertEquals(listOf<Pair<MergeMethod?, Boolean>>(MergeMethod.squash to false), bench.server.choices)
        assertNull(bench.actions.sheet)
        // The next one starts with the server's own choice.
        bench.merge.ask()
        assertEquals(null to true, bench.merge.method to bench.merge.deleteBranch)
    }

    @Test
    fun `a refusal stays, and only a fresh look allows another try`() = runTest {
        for ((code, text) in
            listOf("merge_confirm_stale" to changed, "merge_confirm_required" to words(R.string.mergeconfirm_required))) {
            val bench = asked { server.merged = Written.Refused(code, "x") }
            confirm(bench)
            assertEquals(1, bench.server.merges.size, "never again by itself")
            assertEquals(text, bench.said)
            assertNull(bench.merge.candidate)
            confirm(bench)
            assertEquals(1, bench.server.merges.size)
            // News from the list changes nothing about it.
            bench.pr = pr(shown.copy(headSha = "new"))
            bench.server.git = shown.copy(headSha = "new")
            advanceUntilIdle()
            assertEquals(text, bench.said)
            bench.server.merged = Written.Done(MergeStep.Merged)
            bench.merge.read()
            assertNull(bench.said)
            advanceUntilIdle()
            confirm(bench)
            assertEquals(listOf<String?>("head", "new"), bench.server.merges.map { it.headSha })
        }
    }

    @Test
    fun `a refusal says what stands in the way`() = runTest {
        val texts =
            listOf(
                "base_already_merged" to words(R.string.gitrail_merge_failed_base_merged),
                "stack_untested" to words(R.string.gitrail_merge_failed_stack_untested),
                "merge_not_ready" to words(R.string.gitrail_merge_failed_not_ready),
                "pr_already_merged" to changed,
                null to words(R.string.mergeconfirm_failed, "merge conflict"),
            )
        for ((code, text) in texts) {
            val bench = bench { server.merged = Written.Refused(code, "merge conflict") }
            hold(bench)
            assertEquals(text, bench.said)
            assertEquals(Feedback.Tone.Failed, bench.actions.feedback?.tone)
        }
    }

    @Test
    fun `a merge that goes on at the forge is no failure`() = runTest {
        val bench = asked { server.merged = Written.Done(MergeStep.InProgress) }
        confirm(bench)
        assertEquals(Feedback(words(R.string.android_merge_in_progress), Feedback.Tone.Warning), bench.actions.feedback)
        assertNull(bench.actions.sheet)
    }

    @Test
    fun `an unclear answer is settled by the pull request`() = runTest {
        val merged = words(R.string.prbadge_merged_toast, 42)
        val unconfirmed = words(R.string.android_plan_unconfirmed)
        val failed = Written.Done(MergeStep.Unclear("pr#42 head moved"))
        fun after(answer: Written<MergeStep>, change: Bench.() -> Unit): Words? {
            val bench = bench { server.merged = answer }
            bench.server.gitAfter = { bench.change() }
            hold(bench)
            assertEquals(1, bench.server.merges.size)
            return bench.said
        }
        for (answer in listOf(failed, Written.Lost)) {
            assertEquals(merged, after(answer) { server.git = shown.copy(state = PrState.merged) })
            assertEquals(changed, after(answer) { server.git = shown.copy(headSha = "new") })
            assertEquals(unconfirmed, after(answer) { server.gitFails = true })
        }
        assertEquals(words(R.string.mergeconfirm_failed, "pr#42 head moved"), after(failed) {})
        assertEquals(unconfirmed, after(Written.Lost) {})
    }

    @Test
    fun `a merge that never left says so`() = runTest {
        val bench = bench { server.merged = Written.Offline }
        hold(bench)
        assertEquals(words(R.string.native_actions_failed, words(R.string.native_error_offline)), bench.said)
    }

    @Test
    fun `a merge without a forge takes the session with it`() = runTest {
        val bench = bench(shown.copy(kind = ForgeKind.local))
        hold(bench)
        assertEquals(Departure.Ended, bench.actions.departure)
    }

    @Test
    fun `one merge at a time`() = runTest {
        val bench = bench { server.hold = CompletableDeferred() }
        hold(bench)
        assertTrue(bench.merge.sending)
        assertFalse(bench.merge.canHold)
        hold(bench)
        bench.merge.ask()
        assertNull(bench.actions.sheet)
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals(1, bench.server.merges.size)
        assertFalse(bench.merge.sending)
    }

    @Test
    fun `a screen that is gone forgets what it showed`() = runTest {
        val bench = bench()
        bench.merge.press()
        bench.actions.leave()
        bench.merge.held()
        bench.merge.ask()
        bench.actions.leave()
        advanceUntilIdle()
        assertNull(bench.merge.candidate)
        assertNull(bench.actions.sheet)
        assertEquals(emptyList(), bench.server.calls)
    }

    @Test
    fun `nothing is merged while nobody knows whether it is being reviewed`() = runTest {
        val bench = bench { pr = pr(shown).copy(reviewKnown = false) }
        assertEquals(words(R.string.native_merge_load_failed), bench.merge.lock(shown, bench.pr!!))
        hold(bench)
        assertEquals(emptyList(), bench.server.calls)
    }
}
