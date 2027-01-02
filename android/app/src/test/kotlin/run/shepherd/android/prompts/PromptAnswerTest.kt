package run.shepherd.android.prompts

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
import run.shepherd.android.api.models.BlockPrompt
import run.shepherd.android.server.AnswerOutcome

@OptIn(ExperimentalCoroutinesApi::class)
class PromptAnswerTest {
    private val sent = mutableListOf<Pair<String, Int>>()
    private var outcome: suspend () -> AnswerOutcome = { AnswerOutcome.Delivered }
    private val prompt = BlockPrompt("p1", listOf("Proceed?"), false, true)

    private fun TestScope.answer() =
        PromptAnswer(
            { id, option ->
                sent += id to option
                outcome()
            },
            backgroundScope,
        )

    @Test
    fun `two quick taps send one answer`() = runTest {
        val answer = answer()
        val held = CompletableDeferred<AnswerOutcome>()
        outcome = { held.await() }
        answer.answer(prompt, 0)
        answer.answer(prompt, 1)
        runCurrent()
        answer.answer(prompt, 1)
        assertTrue(answer.sending)
        held.complete(AnswerOutcome.Delivered)
        runCurrent()
        // The block may still show the prompt for a moment.
        assertFalse(answer.isOpen(prompt))
        answer.answer(prompt, 0)
        runCurrent()
        assertEquals(listOf("p1" to 0), sent)
        assertNull(answer.notice)
        assertTrue(answer.isOpen(prompt.copy(id = "p2")))
    }

    @Test
    fun `only an answer that can't have counted may be tried again`() = runTest {
        for (result in AnswerOutcome.entries) {
            val answer = answer()
            outcome = { result }
            answer.answer(prompt, 0)
            runCurrent()
            val locked =
                setOf(AnswerOutcome.Delivered, AnswerOutcome.Unverified, AnswerOutcome.Stale, AnswerOutcome.SessionGone)
            assertEquals(result !in locked, answer.isOpen(prompt), "$result")
            assertEquals(result.takeIf { it != AnswerOutcome.Delivered }, answer.notice)
        }
    }

    @Test
    fun `a notice stays until another prompt comes or it is put away`() = runTest {
        val answer = answer()
        outcome = { AnswerOutcome.Stale }
        answer.answer(prompt, 0)
        runCurrent()
        answer.sync(prompt)
        assertEquals(AnswerOutcome.Stale, answer.notice)
        answer.sync(prompt.copy(id = "p2"))
        assertNull(answer.notice)
        answer.answer(prompt.copy(id = "p2"), 0)
        runCurrent()
        answer.clearNotice()
        assertNull(answer.notice)
    }

    @Test
    fun `an unverified answer keeps its notice when the same prompt gets a new id`() = runTest {
        val answer = answer()
        outcome = { AnswerOutcome.Unverified }
        answer.answer(prompt, 0)
        runCurrent()
        val again = prompt.copy(id = "p2")
        answer.sync(again)
        assertEquals(AnswerOutcome.Unverified, answer.notice)
        assertTrue(answer.isOpen(again))
        answer.sync(BlockPrompt("p3", listOf("Another?"), false, true))
        assertNull(answer.notice)
    }

    @Test
    fun `what arrived is said until it was seen or the next prompt comes`() = runTest {
        val answer = answer()
        answer.answer(prompt, 0)
        assertFalse(answer.delivered)
        runCurrent()
        assertTrue(answer.delivered)
        answer.clearNotice()
        assertFalse(answer.delivered)
        assertFalse(answer.isOpen(prompt), "the block may still show it")
        val next = prompt.copy(id = "p2")
        answer.answer(next, 0)
        runCurrent()
        answer.sync(next)
        assertTrue(answer.delivered)
        answer.sync(prompt.copy(id = "p3"))
        assertFalse(answer.delivered)
    }
}
