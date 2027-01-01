package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.ComposeReplaceRequest.HandoffMode
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.ProviderHandoffStatus.Phase
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.Written

/** The replace cases of `IOSSessionActionsTests.swift` and `ComposeActionsTests.swift`. */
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
}
