package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

/** `PromptCoachTests.swift`; the verdict is in [ShapeProgressTest]. */
@OptIn(ExperimentalCoroutinesApi::class)
class PromptCoachTest {
    private val text = "Change the cache in store.ts to use a Map instead"
    private val asked = mutableListOf<String>()
    private var answer: suspend (String) -> Boolean = { true }

    private fun TestScope.coach() = PromptCoach({ asked += it; answer(it) }, backgroundScope)

    private fun TestScope.pass(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    @Test
    fun `a text is checked once, when it rests`() = runTest {
        val coach = coach()
        coach.update("$text a", true)
        pass(1_400)
        coach.update(" $text \n", true)
        pass(1_400)
        assertEquals(emptyList(), asked)
        pass(100)
        assertEquals(listOf(text), asked)
        assertTrue(coach.visible)
        coach.update("$text, please", true)
        assertFalse(coach.visible)
        coach.update(text, true)
        assertTrue(coach.visible, "known already")
        pass(5_000)
        assertEquals(1, asked.count { it == text })
    }

    @Test
    fun `an answer belongs to its text`() = runTest {
        val late = CompletableDeferred<Boolean>()
        answer = { late.await() }
        val coach = coach()
        coach.update(text, true)
        pass(1_500)
        coach.update("$text and more", true)
        late.complete(true)
        runCurrent()
        assertFalse(coach.visible)
        coach.update(text, true)
        assertTrue(coach.visible)
    }

    @Test
    fun `short texts aren't checked, and a no isn't asked about again`() = runTest {
        answer = { false }
        val coach = coach()
        coach.update("x".repeat(39), true)
        coach.update(text, false)
        pass(5_000)
        assertEquals(emptyList(), asked)
        for (round in 1..2) {
            coach.update(text, true)
            pass(5_000)
            coach.update(text, false)
        }
        assertEquals(listOf(text), asked)
        assertFalse(coach.visible)
    }
}
