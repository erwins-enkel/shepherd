package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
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
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.MergeStep
import run.shepherd.android.server.Written

/** The decommission cases of `IOSSessionActionsTests.swift`, and what a hold must not lose. */
@OptIn(ExperimentalCoroutinesApi::class)
class DecommissionTest {
    private fun TestScope.bench(git: GitState? = git(PrState.none), change: Bench.() -> Unit = {}) =
        Bench(this).apply {
            server.git = git
            change()
        }

    private fun TestScope.asked(git: GitState? = git(PrState.none), change: Bench.() -> Unit = {}) =
        bench(git, change).apply {
            actions.choose(SessionAction.End)
            advanceUntilIdle()
        }

    private fun TestScope.confirm(bench: Bench, choice: PrChoice) {
        bench.actions.end.confirm(choice)
        advanceUntilIdle()
    }

    private val Bench.end
        get() = actions.end

    @Test
    fun `the sheet reads first and offers the choices of the pull request`() = runTest {
        val bench = bench()
        bench.actions.choose(SessionAction.End)
        assertEquals(ActionSheet.End, bench.actions.sheet)
        assertEquals(emptyList(), bench.end.choices)
        advanceUntilIdle()
        assertEquals(listOf(PrChoice.Keep), bench.end.choices)
        assertNull(bench.end.pullRequest)

        assertEquals(PrChoice.entries.toList(), asked(openPr()).end.choices)
        val unmergeable =
            listOf(
                openPr().copy(isDraft = true),
                openPr().copy(mergeStateStatus = MergeStateStatus.dirty),
                openPr().copy(kind = ForgeKind.local),
            )
        for (pr in unmergeable) assertEquals(listOf(PrChoice.Keep, PrChoice.Close), asked(pr).end.choices)
    }

    @Test
    fun `confirming waits a moment`() = runTest {
        val bench = bench()
        bench.actions.choose(SessionAction.End)
        runCurrent()
        advanceTimeBy(349)
        assertFalse(bench.end.canConfirm(PrChoice.Keep))
        bench.end.confirm(PrChoice.Keep)
        assertEquals(emptyList(), bench.server.calls)
        advanceTimeBy(2)
        assertTrue(bench.end.canConfirm(PrChoice.Keep))
        assertFalse(bench.end.canConfirm(PrChoice.Merge))
    }

    @Test
    fun `the pull request comes first, then the session with the chosen processes`() = runTest {
        val gate = MergeResponsibility(PrHandoff.reviewer, "alex", "sam")
        for ((choice, step) in mapOf(PrChoice.Keep to null, PrChoice.Close to "close", PrChoice.Merge to "merge")) {
            val bench = asked(openPr().copy(mergeGate = gate)) { server.leftovers = leftovers("b", "a", "c") }
            bench.end.select("b", true)
            bench.end.select("a", true)
            confirm(bench, choice)
            assertEquals(listOfNotNull(step, "archive a,b"), bench.server.calls)
            assertNull(bench.actions.sheet)
            assertNull(bench.actions.feedback)
            assertEquals(Departure.Ended, bench.actions.departure)
            if (choice == PrChoice.Merge) {
                val confirmed = bench.server.merges.single()
                assertEquals(listOf("head", "alex", "sam"), listOf(confirmed.headSha, confirmed.handoffWho, confirmed.reviewBlockBy))
            }
        }
    }

    @Test
    fun `after a failed archive only the archive is repeated`() = runTest {
        val bench = asked(openPr()) { server.archived = Written.Refused(null, "herdr is down") }
        confirm(bench, PrChoice.Close)
        assertEquals(listOf("close", "archive"), bench.server.calls)
        assertEquals(Feedback(words(R.string.native_archive_failed, "herdr is down"), Feedback.Tone.Failed), bench.actions.feedback)
        assertEquals(ActionSheet.End, bench.actions.sheet)
        assertEquals(listOf(PrChoice.Keep), bench.end.choices)
        assertNull(bench.actions.departure)
        bench.server.archived = Written.Done(Unit)
        confirm(bench, PrChoice.Keep)
        assertEquals(listOf("close", "archive", "archive"), bench.server.calls)
        assertEquals(Departure.Ended, bench.actions.departure)
    }

    @Test
    fun `a refused merge reads the pull request again`() = runTest {
        val bench =
            asked(openPr()) {
                server.merged = Written.Refused("merge_confirm_stale", "changed")
                server.gitAfter = { server.git = openPr(head = "newer") }
            }
        confirm(bench, PrChoice.Merge)
        assertEquals(listOf("merge"), bench.server.calls)
        assertEquals(Feedback.Tone.Failed, bench.actions.feedback?.tone)
        bench.server.merged = Written.Done(MergeStep.Merged)
        confirm(bench, PrChoice.Merge)
        assertEquals(listOf<String?>("head", "newer"), bench.server.merges.map { it.headSha })
        assertEquals(listOf("merge", "merge", "archive"), bench.server.calls)
    }

    @Test
    fun `a step that landed without an answer isn't sent again`() = runTest {
        for ((choice, step, state) in
            listOf(
                Triple(PrChoice.Merge, "merge", PrState.merged),
                Triple(PrChoice.Close, "close", PrState.closed),
            )) {
            val bench =
                asked(openPr()) {
                    server.merged = Written.Lost
                    server.closed = Written.Lost
                    server.gitAfter = { server.git = git(state) }
                }
            confirm(bench, choice)
            assertEquals(listOf(step), bench.server.calls)
            assertTrue(bench.end.settled)
            assertEquals(ActionSheet.End, bench.actions.sheet)
            confirm(bench, choice)
            assertEquals(listOf(step), bench.server.calls)
            confirm(bench, PrChoice.Keep)
            assertEquals(listOf(step, "archive"), bench.server.calls)
        }
    }

    @Test
    fun `the server's word that the step is done counts even if the pull request can't be read`() = runTest {
        val bench =
            asked(openPr()) {
                server.closed = Written.Refused("pr_already_closed", "no open PR")
                server.gitAfter = { server.gitFails = true }
            }
        confirm(bench, PrChoice.Close)
        assertTrue(bench.end.settled)
        assertEquals(listOf(PrChoice.Keep), bench.end.choices)
    }

    @Test
    fun `a merge that failed without saying when is read again like a lost one`() = runTest {
        val bench =
            asked(openPr()) {
                server.merged = Written.Done(MergeStep.Unclear("boom"))
                server.gitAfter = { server.git = git(PrState.merged) }
            }
        confirm(bench, PrChoice.Merge)
        assertEquals(listOf("merge"), bench.server.calls)
        assertTrue(bench.end.settled)
    }

    @Test
    fun `an unconfirmed step with an unreadable pull request offers only to keep it, until it is read`() = runTest {
        val bench =
            asked(openPr()) {
                server.closed = Written.Lost
                server.gitAfter = { server.gitFails = true }
            }
        confirm(bench, PrChoice.Close)
        assertFalse(bench.end.settled)
        assertEquals(words(R.string.android_plan_unconfirmed), bench.actions.feedback?.text)
        assertEquals(listOf(PrChoice.Keep), bench.end.choices)
        assertEquals(listOf(Unchecked.PullRequest), bench.end.facts?.unchecked(bench.now!!))
        bench.server.gitFails = false
        bench.end.read()
        advanceUntilIdle()
        assertEquals(PrChoice.entries.toList(), bench.end.choices)
    }

    @Test
    fun `a merge still running leaves the session alone`() = runTest {
        val bench = asked(openPr()) { server.merged = Written.Done(MergeStep.InProgress) }
        confirm(bench, PrChoice.Merge)
        assertEquals(listOf("merge"), bench.server.calls)
        assertTrue(bench.end.stillMerging)
        assertEquals(listOf(PrChoice.Keep), bench.end.choices)
        assertNull(bench.actions.departure)
        assertTrue(asked(openPr().copy(inMergeQueue = true)).end.stillMerging)
    }

    @Test
    fun `what is being sent can't be dismissed`() = runTest {
        val bench = asked { server.hold = CompletableDeferred() }
        bench.end.confirm(PrChoice.Keep)
        runCurrent()
        bench.actions.dismiss()
        assertEquals(ActionSheet.End, bench.actions.sheet)
        // The list may drop the session before the answer is here.
        bench.now = null
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals(Departure.Ended, bench.actions.departure)
    }

    private fun TestScope.held(git: GitState? = git(PrState.none), change: Bench.() -> Unit = {}) =
        bench(git, change).apply {
            end.held()
            advanceUntilIdle()
        }

    @Test
    fun `a hold ends a session with nothing at stake`() = runTest {
        val merged = git(PrState.merged).copy(headSha = "head")
        for (bench in
            listOf(
                held(),
                held(git = null),
                held { now = situation(session(status = SessionStatus.done)) },
                held(merged) { server.worktree = worktree(ahead = 3) },
            )) {
            assertEquals(listOf("archive"), bench.server.calls)
            assertNull(bench.actions.sheet)
            assertEquals(Departure.Ended, bench.actions.departure)
        }
    }

    @Test
    fun `a hold asks when something is at stake or unknown`() = runTest {
        val merged = git(PrState.merged).copy(headSha = "head")
        val cases =
            mapOf(
                "running" to held { now = situation(session(status = SessionStatus.running)) },
                "blocked" to held { now = situation(session(status = SessionStatus.blocked)) },
                "working while blocked" to
                    held { now = situation(session(status = SessionStatus.blocked), shown = SessionStatus.running) },
                "dirty" to held { server.worktree = worktree(dirty = true) },
                "commits without a pull request" to held { server.worktree = worktree(ahead = 1) },
                "commits without a forge" to held(git = null) { server.worktree = worktree(ahead = 1) },
                "closed" to held(git(PrState.closed)) { server.worktree = worktree(ahead = 1) },
                "commits after the merge" to held(merged) { server.worktree = worktree(ahead = 4, head = "later") },
                "merged, head unknown" to held(git(PrState.merged)) { server.worktree = worktree(ahead = 4, head = null) },
                "open" to held(openPr()),
                "leftovers" to held { server.leftovers = leftovers("vite") },
                "processes undetectable" to held { server.leftovers = leftovers(unavailable = true) },
                "leftovers unreadable" to held { server.leftovers = null },
                "worktree unreadable" to held { server.worktree = null },
                "worktree unknown" to held { server.worktree = worktree(dirty = null, ahead = null) },
                "pull request unreadable" to held { server.gitFails = true },
            )
        for ((name, bench) in cases) {
            assertEquals(emptyList(), bench.server.calls, name)
            assertEquals(ActionSheet.End, bench.actions.sheet, name)
            assertTrue(bench.end.canConfirm(PrChoice.Keep), name)
            assertNull(bench.actions.departure, name)
        }
    }

    @Test
    fun `the sheet names what is unfinished and what it couldn't check`() = runTest {
        fun Bench.unfinished() = end.facts?.unfinished(now!!)
        fun Bench.unchecked() = end.facts?.unchecked(now!!)
        val running =
            held {
                now = situation(session(status = SessionStatus.running))
                server.worktree = worktree(dirty = true, ahead = 2)
            }
        assertEquals(listOf(Unfinished.Working, Unfinished.Uncommitted, Unfinished.Unmerged), running.unfinished())
        assertEquals(emptyList(), running.unchecked())
        assertEquals(listOf(Unfinished.Waiting), held { now = situation(session(status = SessionStatus.blocked)) }.unfinished())
        val blind =
            held {
                server.gitFails = true
                server.worktree = null
            }
        assertEquals(emptyList(), blind.unfinished())
        assertEquals(listOf(Unchecked.PullRequest, Unchecked.Worktree), blind.unchecked())
        val shared =
            held {
                now = situation(session().copy(isolated = false))
                server.worktree = worktree(dirty = null, ahead = null)
            }
        assertEquals(emptyList(), shared.unchecked())
    }

    @Test
    fun `a failed hold stays on the session`() = runTest {
        val bench = held { server.archived = Written.Offline }
        val offline = words(R.string.native_archive_failed, words(R.string.native_error_offline))
        assertEquals(offline, bench.actions.feedback?.text)
        assertNull(bench.actions.sheet)
        assertNull(bench.actions.departure)
        assertFalse(bench.actions.busy)
    }

    @Test
    fun `an archived or stale session can't be ended`() = runTest {
        for (now in listOf(situation(session(status = SessionStatus.archived)), situation(live = false), null)) {
            val bench = held { this.now = now }
            bench.actions.choose(SessionAction.End)
            advanceUntilIdle()
            assertEquals(emptyList(), bench.server.calls)
            assertNull(bench.actions.sheet)
        }
    }

    @Test
    fun `the choices of a retried read wait a moment as well`() = runTest {
        val bench = asked { server.gitFails = true }
        assertTrue(bench.end.canConfirm(PrChoice.Keep))
        bench.server.gitFails = false
        bench.end.read()
        runCurrent()
        assertFalse(bench.end.reading)
        assertFalse(bench.end.canConfirm(PrChoice.Keep))
        advanceTimeBy(351)
        assertTrue(bench.end.canConfirm(PrChoice.Keep))
    }

    @Test
    fun `a sheet goes with its screen, and its facts with it`() = runTest {
        val bench = asked { server.worktree = worktree(dirty = true) }
        bench.actions.leave()
        assertNull(bench.actions.sheet)
        assertNull(bench.end.facts)
        assertFalse(bench.end.canConfirm(PrChoice.Keep))
        bench.actions.choose(SessionAction.End)
        bench.actions.leave()
        advanceUntilIdle()
        assertNull(bench.end.facts)
        assertFalse(bench.end.armed)
    }

    @Test
    fun `a hold whose screen is gone opens no sheet and says that nothing ended`() = runTest {
        val bench = bench { server.worktree = worktree(dirty = true) }
        bench.end.held()
        bench.actions.leave()
        advanceUntilIdle()
        assertNull(bench.actions.sheet)
        assertNull(bench.end.facts)
        assertEquals(emptyList(), bench.server.calls)
        assertEquals(words(R.string.android_end_not_held), bench.actions.feedback?.text)
    }

    @Test
    fun `a merge still running is told even without the sheet`() = runTest {
        val bench =
            asked(openPr()) {
                server.merged = Written.Done(MergeStep.InProgress)
                server.hold = CompletableDeferred()
            }
        bench.end.confirm(PrChoice.Merge)
        runCurrent()
        bench.actions.leave()
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertNull(bench.actions.sheet)
        assertEquals(words(R.string.android_end_still_merging), bench.actions.feedback?.text)
        assertEquals(listOf("merge"), bench.server.calls)
    }
}
