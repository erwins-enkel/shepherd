package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** The cases of `RecapDetailStateTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class RecapPreviewTest {
    private fun recap(id: String = "s1", at: Long = 1_000) = Recap(id, RecapState.ready, "Done", "Summary", emptyList(), at)

    @Test
    fun `a failed read can be tried again`() = runTest {
        var fails = true
        val page = RecapPreview({ if (fails) throw ServerProblemException(ServerProblem.Unreachable) else recap() }, this)
        page.read("s1", since = 1_000)
        advanceUntilIdle()
        assertEquals(ServerProblem.Unreachable, page.problem)
        assertNull(page.recap)
        fails = false
        page.read("s1", since = 1_000)
        advanceUntilIdle()
        assertNull(page.problem)
        assertEquals(recap(), page.recap)
    }

    @Test
    fun `an answer older than the list isn't shown and can be read again`() = runTest {
        var answer: Recap? = recap(at = 1_000)
        val page = RecapPreview({ answer }, this)
        page.read("s1", since = 2_000)
        advanceUntilIdle()
        assertTrue(page.outdated)
        assertNull(page.recap)
        answer = null
        page.read("s1", since = 2_000)
        advanceUntilIdle()
        assertTrue(page.outdated, "the list has one")
        answer = recap(at = 2_000)
        page.read("s1", since = 2_000)
        advanceUntilIdle()
        assertFalse(page.outdated)
        assertEquals(2_000, page.recap?.updatedAt)
    }

    @Test
    fun `a late answer doesn't show for another session`() = runTest {
        val late = CompletableDeferred<Recap?>()
        val page = RecapPreview({ if (it == "a") late.await() else recap(it) }, this)
        page.read("a")
        runCurrent()
        page.read("b")
        advanceUntilIdle()
        late.complete(recap("a"))
        advanceUntilIdle()
        assertEquals("b", page.recap?.sessionId)
    }

    @Test
    fun `without a time to compare, no recap is an answer`() = runTest {
        val page = RecapPreview({ null }, this)
        page.read("s1")
        advanceUntilIdle()
        assertTrue(page.loaded)
        assertFalse(page.outdated)
    }
}
