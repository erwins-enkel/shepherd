package run.shepherd.android.ui

import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class MotionRestTest {
    private fun TestScope.pass(millis: Long) {
        advanceTimeBy(millis)
        runCurrent()
    }

    @Test
    fun `it rests after a minute without input and wakes with the next`() = runTest {
        val rest = MotionRest { testScheduler.currentTime }
        backgroundScope.launch { rest.watch() }
        pass(59_999)
        assertTrue(rest.awake)
        pass(1)
        assertFalse(rest.awake)
        repeat(2) {
            rest.wake()
            assertTrue(rest.awake)
            pass(59_999)
            assertTrue(rest.awake)
            pass(1)
            assertFalse(rest.awake)
        }
    }

    @Test
    fun `input starts the minute again`() = runTest {
        val rest = MotionRest { testScheduler.currentTime }
        backgroundScope.launch { rest.watch() }
        pass(40_000)
        rest.wake()
        pass(59_999)
        assertTrue(rest.awake)
        pass(1)
        assertFalse(rest.awake)
    }

    @Test
    fun `it rests at once in the background and wakes in front`() = runTest {
        val rest = MotionRest { testScheduler.currentTime }
        val front = launch { rest.watch() }
        pass(1_000)
        front.cancelAndJoin()
        assertFalse(rest.awake)
        rest.wake()
        assertFalse(rest.awake, "a status change in the background")
        backgroundScope.launch { rest.watch() }
        runCurrent()
        assertTrue(rest.awake)
    }
}
