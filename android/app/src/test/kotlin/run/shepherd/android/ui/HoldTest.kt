package run.shepherd.android.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class HoldTest {
    private suspend fun TestScope.frame(ms: Long = 16): Long {
        delay(ms)
        return currentTime
    }

    private var progress = 0f
    private var held = false

    private fun TestScope.press() = launch {
        holding({ frame() }) { progress = it }
        held = true
    }

    @Test
    fun `it takes the whole time`() = runTest {
        press()
        advanceTimeBy(HOLD_MS)
        assertFalse(held)
        assertTrue(progress > 0.9f)
        advanceUntilIdle()
        assertTrue(held)
        assertEquals(1f, progress)
    }

    @Test
    fun `letting go early calls it off`() = runTest {
        for (after in listOf(1, HOLD_MS / 2, HOLD_MS - 50)) {
            val finger = press()
            advanceTimeBy(after)
            finger.cancel()
            advanceUntilIdle()
            assertFalse(held, "after $after ms")
        }
    }

    @Test
    fun `a screen that stood still doesn't count as held`() = runTest {
        var frames = 0
        val finger = launch { holding({ frame(if (++frames == 3) 60_000 else 16) }) { progress = it } }
        advanceTimeBy(60_100)
        assertTrue(progress < TAP_SHARE)
        finger.cancel()
    }
}
