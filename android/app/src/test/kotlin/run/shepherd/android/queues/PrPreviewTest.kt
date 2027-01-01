package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.DependabotCommandBody.Command
import run.shepherd.android.api.models.MergeConfirmRefusal
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.words
import run.shepherd.android.server.PrMergeAnswer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written

/** Reading, merging and fixing a pull request from Next, with the cases of `UpNextPrsTests.swift` about its sheet. */
@OptIn(ExperimentalCoroutinesApi::class)
class PrPreviewTest {
    private val server = FakeQueues()
    private val shown = pr(4)

    /** With [pr] open, as the server lists it and has it now. */
    private fun test(pr: UpNextPr = shown, now: suspend () -> UpNextPr? = { pr }, body: suspend TestScope.(ServerQueues) -> Unit) =
        runTest {
            val queues = ServerQueues(server, MutableStateFlow(true), MutableStateFlow(emptyMap()), {}, backgroundScope)
            server.upNext = { Versioned.New(snapshot(prs = listOf(pr)), null) }
            server.sync = now
            queues.show(HerdLens.Next)
            runCurrent()
            queues.open(pr)
            runCurrent()
            server.reads.clear()
            body(queues)
        }

    private fun TestScope.ask(queues: ServerQueues) {
        queues.pullRequest.ask()
        advanceTimeBy(351)
    }

    private fun TestScope.confirm(queues: ServerQueues) {
        queues.pullRequest.confirm()
        runCurrent()
    }

    private val ServerQueues.said
        get() = next.feedback?.text

    private fun ServerQueues.lists() = recommendations?.pullRequests.orEmpty().map { it.number }

    @Test
    fun `a merge sends the revision that was shown, once, and the row leaves`() = test { queues ->
        val preview = queues.pullRequest
        assertEquals("body", preview.body)
        preview.ask()
        confirm(queues)
        assertEquals(emptyList(), server.writes, "a tap meant for something else")
        advanceTimeBy(351)
        preview.deleteBranch = false
        preview.confirm()
        preview.confirm()
        runCurrent()
        assertEquals(listOf("sync 4"), server.reads.take(1))
        assertEquals(listOf("merge 4 head default false"), server.writes)
        assertEquals(words(R.string.prbadge_merged_toast, 4L), queues.said)
        assertEquals(emptyList(), queues.lists())
        assertNull(preview.pr)
    }

    @Test
    fun `nothing is merged when it changed since it was shown`() {
        for (now in
            listOf(
                shown.copy(headSha = "other"),
                shown.copy(baseRefName = "dev"),
                shown.copy(action = UpNextPrAction.review),
                shown.copy(checks = ChecksState.failure),
                null,
            )) test { queues ->
            ask(queues)
            server.sync = { now }
            confirm(queues)
            assertEquals(emptyList(), server.writes)
            assertEquals(words(R.string.android_merge_changed), queues.said)
            assertNull(queues.pullRequest.question)
            if (now == null) assertEquals(PrPreview.Check.Gone, queues.pullRequest.check)
            else assertEquals(now, queues.pullRequest.pr)
        }
    }

    @Test
    fun `one nobody reviewed can't be merged`() = test(pr(4, UpNextPrBand.review, UpNextPrAction.review)) { queues ->
        assertFalse(queues.pullRequest.canMerge)
        ask(queues)
        assertNull(queues.pullRequest.question)
    }

    @Test
    fun `a pull request that can't be read isn't merged, unless the server never can`() {
        test(now = { offline() }) { queues ->
            assertEquals(PrPreview.Check.Failed, queues.pullRequest.check)
            ask(queues)
            assertNull(queues.pullRequest.question)
        }
        test { queues ->
            ask(queues)
            server.sync = { offline() }
            confirm(queues)
            assertEquals(words(R.string.android_next_pr_unchecked), queues.said)
        }
        assertEquals(emptyList(), server.writes)
        test(now = { throw ServerProblemException(ServerProblem.ServerFailure(503)) }) { queues ->
            assertEquals(PrPreview.Check.AsListed, queues.pullRequest.check)
            ask(queues)
            confirm(queues)
            assertEquals(listOf("merge 4 head default true"), server.writes)
        }
    }

    @Test
    fun `one that no longer waits is never called merged`() = test(now = { null }) { queues ->
        assertEquals(PrPreview.Check.Gone, queues.pullRequest.check)
        assertFalse(queues.pullRequest.free)
        assertNull(queues.said)
    }

    @Test
    fun `someone else's turn is shown and confirmed with what the server says`() = test { queues ->
        val gate = MergeResponsibility(handoff = PrHandoff.merger, handoffWho = "kai")
        val confirmed = mutableListOf<MergeConfirmation>()
        server.merge = {
            confirmed += it
            if (it.handoffWho == "kai") Written.Done(PrMergeAnswer.Merged)
            else Written.Done(PrMergeAnswer.Asks(MergeConfirmRefusal("x", gate = gate, headSha = "head", baseRefName = "main")))
        }
        ask(queues)
        confirm(queues)
        val question = assertNotNull(queues.pullRequest.question)
        assertTrue(question.takeover)
        assertFalse(queues.pullRequest.canConfirm, "the new question has to be read first")
        advanceTimeBy(351)
        confirm(queues)
        assertEquals(listOf(null, "kai"), confirmed.map { it.handoffWho })
        assertEquals(words(R.string.prbadge_merged_toast, 4L), queues.said)
    }

    @Test
    fun `a question about another revision or an unknown turn has to be looked at anew`() {
        val other = MergeConfirmRefusal("x", gate = MergeResponsibility(handoff = PrHandoff.merger), headSha = "new", baseRefName = "main")
        val unknown = other.copy(gate = MergeResponsibility(handoff = PrHandoff.unknown_default_open_api), headSha = "head")
        for ((refusal, text) in listOf(other to R.string.android_merge_changed, unknown to R.string.android_merge_unknown_gate))
            test { queues ->
                server.merge = { Written.Done(PrMergeAnswer.Asks(refusal)) }
                ask(queues)
                confirm(queues)
                assertEquals(words(text), queues.said)
                assertNull(queues.pullRequest.question)
            }
    }

    @Test
    fun `an unclear merge is never called done`() = test { queues ->
        server.merge = { Written.Done(PrMergeAnswer.Unclear("timeout")) }
        ask(queues)
        confirm(queues)
        assertEquals(words(R.string.mergeconfirm_failed, "timeout"), queues.said, "it still waits")
        ask(queues)
        server.merge = {
            server.sync = { null }
            Written.Done(PrMergeAnswer.Unclear("timeout"))
        }
        confirm(queues)
        assertEquals(words(R.string.android_plan_unconfirmed), queues.said)
        assertEquals(listOf(4L), queues.lists())
    }

    @Test
    fun `an answer about one pull request doesn't touch the next`() = test { queues ->
        val answer = CompletableDeferred<Written<PrMergeAnswer>>()
        server.merge = { answer.await() }
        ask(queues)
        confirm(queues)
        queues.pullRequest.dismiss()
        assertEquals(4, queues.pullRequest.pr?.number, "what is being sent keeps its sheet")
        queues.pullRequest.close()
        server.sync = { pr(5) }
        queues.open(pr(5))
        answer.complete(Written.Done(PrMergeAnswer.Merged))
        runCurrent()
        assertEquals(5, queues.pullRequest.pr?.number)
        assertEquals(words(R.string.prbadge_merged_toast, 4L), queues.said)
    }

    @Test
    fun `a fix starts a session, or says why not`() = test(pr(4, UpNextPrBand.blocked, UpNextPrAction.fix)) { queues ->
        for ((code, text) in
            listOf(
                "head_not_in_repo" to R.string.upnext_pr_fix_fork,
                "pr_in_flight" to R.string.upnext_pr_fix_in_flight,
                null to R.string.upnext_pr_fix_failed,
            )) {
            server.begin = { Written.Refused(code, "x") }
            queues.pullRequest.fix()
            runCurrent()
            assertEquals(words(text, 4L), queues.said)
        }
        assertEquals(listOf(4L), queues.lists())
        server.begin = { Written.Done(run.shepherd.android.herd.session("fixer")) }
        queues.pullRequest.fix()
        runCurrent()
        assertEquals("fixer", queues.started)
        assertEquals(emptyList(), queues.lists())
        assertNull(queues.pullRequest.pr)
    }

    @Test
    fun `Dependabot is asked once per pull request`() =
        test(pr(4, UpNextPrBand.dependabot, UpNextPrAction.dependabot_rebase, kind = PrKind.dependabot)) { queues ->
            repeat(2) {
                queues.pullRequest.rebase()
                runCurrent()
            }
            assertEquals(listOf("rebase 4"), server.writes)
            assertEquals(words(R.string.native_ios_upnext_pr_rebase_requested, 4L), queues.said)
        }

    @Test
    fun `a review starts at once, and the pull request goes on waiting`() = test { queues ->
        queues.review("review it")
        runCurrent()
        assertEquals(listOf(UpNextPrRules.reviewRequest(shown, "main", "review it")), server.created)
        assertEquals("new", queues.started)
        assertNull(queues.pullRequest.pr)
        assertEquals(listOf(4L), queues.lists())
    }

    @Test
    fun `a review that didn't start keeps its sheet`() = test { queues ->
        server.create = { Written.Refused(null, "no room") }
        queues.review("review it")
        runCurrent()
        assertEquals(words(R.string.native_actions_failed, "no room"), queues.said)
        assertEquals(4, queues.pullRequest.pr?.number)
        assertNull(queues.started)
    }

    @Test
    fun `a review without a known start isn't sent`() = test(pr(4, base = null)) { queues ->
        server.branch = { offline() }
        queues.review("review it")
        runCurrent()
        assertEquals(emptyList(), server.created)
        assertNotNull(queues.said)
    }

    private val bot = pr(4, UpNextPrBand.dependabot, kind = PrKind.dependabot)

    @Test
    fun `Dependabot rebuilds one that stays, and closes one it is to ignore`() = test(bot) { queues ->
        val preview = queues.pullRequest
        preview.command(Command.recreate, null)
        runCurrent()
        assertEquals(words(R.string.depcmd_recreate_asked, 4), queues.said)
        assertEquals(listOf(4L), queues.lists())
        server.done = { Written.Refused(null, "x") }
        preview.command(Command.ignore_major, "libc")
        runCurrent()
        assertEquals(words(R.string.depcmd_failed, 4), queues.said)
        assertEquals(listOf(4L), queues.lists())
        assertEquals(4, preview.pr?.number)
        server.done = { Written.Done(Unit) }
        preview.command(Command.ignore_major, "libc")
        runCurrent()
        assertEquals(words(R.string.depcmd_ignore_asked, 4), queues.said)
        assertEquals(emptyList(), queues.lists())
        assertNull(preview.pr)
        assertEquals(listOf("recreate 4 this", "ignore_major 4 libc", "ignore_major 4 libc"), server.writes)
    }

    @Test
    fun `only Dependabot's own take its commands`() = test { queues ->
        queues.pullRequest.command(Command.recreate, null)
        runCurrent()
        assertEquals(emptyList(), server.writes)
    }

    @Test
    fun `a merged one doesn't count as ready any more`() = test { queues ->
        assertEquals(1, queues.readyPrs)
        ask(queues)
        confirm(queues)
        assertEquals(0, queues.readyPrs)
    }
}
