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
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.ComposeReplaceRequest.HandoffMode
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.ProviderHandoffStatus.Phase
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionMoveRequest
import run.shepherd.android.api.models.SessionMoveRequestTarget
import run.shepherd.android.api.models.SessionMoveResponse
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.machines.MachineRefusal
import run.shepherd.android.machines.MachineWords
import run.shepherd.android.machines.linux
import run.shepherd.android.machines.mac
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** The continue cases of `IOSSessionActionsTests.swift`, `ComposeActionsTests.swift` and `ComposeContinuationTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class ContinueWithTest {
    private fun TestScope.asked() =
        Bench(this).apply {
            actions.choose(SessionAction.ContinueWith)
            advanceUntilIdle()
        }

    private fun TestScope.confirm(bench: Bench) {
        bench.actions.submit()
        advanceUntilIdle()
    }

    @Test
    fun `it starts from the session's CLI and sends what was chosen`() = runTest {
        val bench = asked()
        val form = bench.actions.continueWith
        assertEquals(AgentProvider.claude, form.choice.provider)
        form.pick(codex)
        form.pickModel("gpt-6.2-sol")
        form.pickEffort("ultra")
        form.pick(HandoffMode.summarize)
        confirm(bench)
        assertEquals(
            ComposeReplaceRequest("request 1", codex, "gpt-6.2-sol", "ultra", HandoffMode.summarize),
            bench.server.replacements.single(),
        )
        assertNull(bench.actions.sheet)
        assertEquals(1, bench.refreshes)
    }

    @Test
    fun `another CLI or model drops what it doesn't have`() = runTest {
        val bench = asked()
        val form = bench.actions.continueWith
        form.pick(codex)
        form.pickModel("gpt-6.2-sol")
        form.pickEffort("ultra")
        form.pickModel("gpt-6-luna")
        assertEquals("default", form.choice.effort)
        form.pick(AgentProvider.claude)
        assertEquals("default", form.choice.model)
        confirm(bench)
        val sent = bench.server.replacements.single()
        assertEquals(listOf(null, null), listOf(sent.model, sent.effort))
    }

    @Test
    fun `an unanswered choice is repeated under its id, any answer settles it`() = runTest {
        val bench = asked()
        bench.server.replaced = Written.Lost
        confirm(bench)
        assertEquals(words(R.string.android_plan_unconfirmed), bench.actions.feedback?.text)
        bench.server.replaced = Written.Offline
        confirm(bench)
        bench.actions.dismiss()
        bench.actions.choose(SessionAction.ContinueWith)
        bench.server.replaced = Written.Refused("handoff_failed", "x")
        confirm(bench)
        assertEquals(words(R.string.handoff_failed), bench.actions.feedback?.text)
        bench.server.replaced = Written.Refused(null, "x")
        confirm(bench)
        assertEquals(words(R.string.experiment_action_failed), bench.actions.feedback?.text)
        assertEquals(
            listOf<String?>("request 1", "request 1", "request 1", "request 2"),
            bench.server.replacements.map { it.requestId },
        )
    }

    @Test
    fun `another choice is another request`() = runTest {
        val bench = asked()
        bench.server.replaced = Written.Lost
        confirm(bench)
        bench.actions.continueWith.pickModel("opus")
        confirm(bench)
        assertEquals(listOf<String?>("request 1", "request 2"), bench.server.replacements.map { it.requestId })
    }

    @Test
    fun `it says when the handoff isn't complete`() = runTest {
        fun handoff(phase: Phase, vararg gaps: String) =
            session().copy(
                providerHandoff = ProviderHandoffStatus("h", phase, AgentProvider.claude, codex, gaps.toList(), 0)
            )
        val cases =
            listOf(
                handoff(Phase.pending) to R.string.handoff_waiting,
                handoff(Phase.observed, "git") to R.string.handoff_partial,
                handoff(Phase.observed) to null,
                session() to null,
            )
        for ((answer, text) in cases) {
            val bench = asked()
            bench.server.replaced = Written.Done(answer)
            confirm(bench)
            assertEquals(text?.let { words(it) }, bench.actions.feedback?.text)
        }
    }

    private val movable = session().copy(branch = "work/continue")
    private val both = PlacementPreview(active = true, machines = listOf(linux, mac), withoutCheckout = listOf("mac"))

    /** The sheet is open, this server is Linux, and the Mac can be picked. */
    private fun TestScope.offered(session: Session = movable, answer: () -> PlacementPreview? = { both }) =
        Bench(this, situation(session)).apply {
            machines.answer = answer
            actions.choose(SessionAction.ContinueWith)
            advanceUntilIdle()
        }

    private fun warning(vararg ids: Int) = Feedback(ids.map { words(it, mac.name) }.joined("\n"), Feedback.Tone.Warning)

    @Test
    fun `only work on a branch of its own gets a choice, and only when there is one`() = runTest {
        val bench = offered()
        val form = bench.actions.continueWith
        assertEquals(listOf(linux, mac), form.machines)
        assertEquals(listOf(false, true), form.machines.map(form::needsClone))
        assertNull(form.choice.target)
        assertEquals(listOf(PlacementRequest("/repos/a")), bench.machines.asked)

        for (fixed in listOf(movable.copy(branch = null), movable.copy(branch = ""), movable.copy(isolated = false), movable.copy(host = mac))) {
            val other = offered(fixed)
            assertEquals(emptyList(), other.actions.continueWith.machines)
            assertEquals(emptyList(), other.machines.asked)
        }
        for (answer in listOf(null, PlacementPreview(active = false, machines = listOf(linux, mac)), PlacementPreview(active = true, machines = listOf(linux)), PlacementPreview(active = true))) {
            val other = offered { answer }.actions.continueWith
            assertEquals(emptyList(), other.machines)
            assertFalse(other.machinesFailed)
        }
    }

    @Test
    fun `a failed check is said, and the session can still go on here`() = runTest {
        val bench = offered { throw ServerProblemException(ServerProblem.Unreachable) }
        assertTrue(bench.actions.continueWith.machinesFailed)
        confirm(bench)
        assertEquals(listOf("replace"), bench.server.calls)
        bench.machines.answer = { both }
        bench.actions.choose(SessionAction.ContinueWith)
        advanceUntilIdle()
        assertFalse(bench.actions.continueWith.machinesFailed)
        assertEquals(listOf(linux, mac), bench.actions.continueWith.machines)
    }

    @Test
    fun `its own machine means the same session`() = runTest {
        val bench = offered()
        bench.actions.continueWith.pick(mac)
        bench.actions.continueWith.pick(linux)
        confirm(bench)
        assertEquals(listOf("replace"), bench.server.calls)
    }

    @Test
    fun `another machine gets what was chosen, and the moved session opens`() = runTest {
        val bench = offered()
        val form = bench.actions.continueWith
        form.pick(mac)
        form.pick(codex)
        form.pickModel("gpt-6.2-sol")
        form.pickEffort("high")
        form.pick(HandoffMode.summarize)
        confirm(bench)
        assertEquals(listOf("move"), bench.server.calls)
        assertEquals(
            SessionMoveRequest(SessionMoveRequestTarget("mac"), codex, "gpt-6.2-sol", "high", SessionMoveRequest.HandoffMode.summarize),
            bench.server.moves.single(),
        )
        assertEquals(listOf<Pair<String, Feedback?>>("moved" to null), bench.listed)
        assertEquals(Departure.Replaced("moved"), bench.actions.departure)
        assertNull(bench.actions.sheet)

        val plain = offered()
        plain.actions.continueWith.pick(mac)
        confirm(plain)
        assertEquals(
            SessionMoveRequest(SessionMoveRequestTarget("mac"), AgentProvider.claude, handoffMode = SessionMoveRequest.HandoffMode.resume),
            plain.server.moves.single(),
        )
    }

    @Test
    fun `an original that stays is said on the moved session`() = runTest {
        val bench = offered()
        bench.server.moved = Written.Done(SessionMoveResponse(archived = false, session = session("moved")))
        bench.actions.continueWith.pick(mac)
        confirm(bench)
        assertEquals(listOf<Pair<String, Feedback?>>("moved" to warning(R.string.experiment_move_not_archived)), bench.listed)
        assertEquals(Departure.Replaced("moved"), bench.actions.departure)
    }

    @Test
    fun `a held move is said where its session still is`() = runTest {
        val gone = offered()
        gone.server.moved = Written.Done(SessionMoveResponse(archived = true, held = true))
        gone.actions.continueWith.pick(mac)
        confirm(gone)
        assertEquals(listOf(warning(R.string.experiment_move_held)), gone.held)
        assertEquals(Departure.Ended, gone.actions.departure)

        val kept = offered()
        kept.server.moved = Written.Done(SessionMoveResponse(archived = false, held = true))
        kept.actions.continueWith.pick(mac)
        confirm(kept)
        assertEquals(warning(R.string.experiment_move_held, R.string.experiment_move_not_archived), kept.actions.feedback)
        assertEquals(emptyList(), kept.held)
        assertNull(kept.actions.departure)
        assertNull(kept.actions.sheet)
    }

    @Test
    fun `a refused move says why and can be tried again`() = runTest {
        val rejected = MachineRefusal("remote_rejected", "no room")
        val cases =
            listOf(
                Written.Refused("handoff_push_failed", "x") to words(R.string.experiment_move_push_failed, "x"),
                Written.Refused("handoff_commit_failed", "x") to words(R.string.experiment_move_push_failed, "x"),
                Written.Refused("move_merging") to words(R.string.experiment_move_merging),
                Written.Refused("move_no_branch") to words(R.string.experiment_move_no_branch),
                Written.Refused("move_unsupported_kind") to words(R.string.experiment_move_unsupported),
                Written.Refused("handoff_in_progress") to words(R.string.experiment_move_in_progress),
                Written.Refused("in_progress") to words(R.string.experiment_move_in_progress),
                Written.Refused("move_project_missing_here") to words(R.string.experiment_move_project_missing_here),
                Written.Refused("remote_rejected", "no room", rejected) to MachineWords.failure(rejected, mac.name),
                Written.Refused("future_code") to words(R.string.experiment_action_failed),
                Written.Offline to words(R.string.native_actions_failed, words(R.string.native_error_offline)),
            )
        for ((answer, text) in cases) {
            val bench = offered()
            bench.server.moved = answer
            bench.actions.continueWith.pick(mac)
            confirm(bench)
            assertEquals(Feedback(text, Feedback.Tone.Failed), bench.actions.feedback)
            assertEquals(ActionSheet.ContinueWith, bench.actions.sheet)
            assertEquals(mac, bench.actions.continueWith.choice.target)
            assertNull(bench.actions.departure)
        }
    }

    @Test
    fun `an unanswered move closes the sheet, so it isn't sent twice`() = runTest {
        val bench = offered()
        bench.server.moved = Written.Lost
        bench.actions.continueWith.pick(mac)
        confirm(bench)
        confirm(bench)
        assertEquals(listOf("move"), bench.server.calls)
        assertEquals(warning(R.string.experiment_move_unknown), bench.actions.feedback)
        assertNull(bench.actions.sheet)
        assertNull(bench.actions.departure)
        assertEquals(1, bench.refreshes)
    }

    @Test
    fun `a move on its way can't be changed or repeated, and its session is listed even after leaving`() = runTest {
        val bench = offered()
        bench.server.hold = CompletableDeferred()
        bench.actions.continueWith.pick(mac)
        bench.actions.submit()
        runCurrent()
        bench.actions.continueWith.pick(linux)
        bench.actions.submit()
        bench.actions.leave()
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals(listOf("move"), bench.server.calls)
        assertEquals(mac, bench.actions.continueWith.choice.target)
        assertEquals("moved", bench.listed.single().first)
        bench.actions.enter()
        assertNull(bench.actions.departure)
    }
}
