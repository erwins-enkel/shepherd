package run.shepherd.android.dictation

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

@OptIn(ExperimentalCoroutinesApi::class)
class WhisperStatusTest {
    private var calls = 0
    private var answer = CompletableDeferred<Boolean>()

    private suspend fun ask(): Boolean {
        calls++
        return answer.await()
    }

    private fun fail() = answer.completeExceptionally(ServerProblemException(ServerProblem.Unreachable))

    @Test
    fun `it is asked once at a time and remembers a clear answer`() = runTest {
        val status = WhisperStatus(::ask, backgroundScope)
        status.refresh()
        status.refresh()
        runCurrent()
        assertEquals(1 to null, calls to status.known)
        answer.complete(true)
        assertEquals(true, status.resolve())
        assertEquals(1, calls)
        answer = CompletableDeferred()
        status.refresh()
        runCurrent()
        fail()
        runCurrent()
        assertEquals(2 to true, calls to status.known)
    }

    @Test
    fun `without an answer it is asked once more`() = runTest {
        val status = WhisperStatus(::ask, backgroundScope)
        status.refresh()
        runCurrent()
        val resolving = async { status.resolve() }
        runCurrent()
        val first = answer
        answer = CompletableDeferred()
        first.completeExceptionally(ServerProblemException(ServerProblem.Unreachable))
        runCurrent()
        assertEquals(2, calls)
        answer.complete(true)
        assertEquals(true, resolving.await())
    }

    @Test
    fun `a silent server doesn't hold up the text for long`() = runTest {
        assertNull(WhisperStatus(::ask, backgroundScope).resolve())
        assertEquals(5_000, currentTime)
    }
}
