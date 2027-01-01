package run.shepherd.android.updates

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.updates.AppUpdate.Answer

@OptIn(ExperimentalCoroutinesApi::class)
class AppUpdateTest {
    private var asked = 0
    private var fromStore = true
    private var answer: () -> Int? = { null }
    private var clock = 1_000_000L
    private val saved = mutableListOf<Int>()
    private val foreground = MutableStateFlow(false)
    private val store =
        object : AppStore {
            override val installedFromIt
                get() = fromStore

            override suspend fun newer(): Int? {
                asked++
                return answer()
            }
        }

    private fun TestScope.update(dismissed: Int? = null) =
        AppUpdate(store, dismissed, saved::add) { clock }.also { it.follow(foreground, backgroundScope) }

    private fun TestScope.reopen(after: Long = 0) {
        foreground.value = false
        runCurrent()
        clock += after
        foreground.value = true
        runCurrent()
    }

    @Test
    fun `asks in the foreground only, and an answer counts for six hours`() = runTest {
        val update = update()
        runCurrent()
        assertEquals(0, asked)
        assertEquals(Answer.Unknown, update.state.value.answer)
        reopen()
        assertEquals(Answer.Current, update.state.value.answer)
        reopen(AppUpdate.INTERVAL.inWholeMilliseconds - 1)
        assertEquals(1, asked)
        reopen(1)
        assertEquals(2, asked)
        reopen(-60_000)
        assertEquals(3, asked)
    }

    @Test
    fun `a failure never reads as up to date and is made up for the next time`() = runTest {
        val update = update()
        answer = { throw AppStoreException("offline") }
        reopen()
        assertEquals(Answer.Failed, update.state.value.answer)
        assertFalse(update.state.value.hint)
        answer = { 7 }
        reopen()
        assertEquals(Answer.Available(7), update.state.value.answer)
        // A version that was there is still there.
        answer = { throw AppStoreException("offline") }
        reopen(AppUpdate.INTERVAL.inWholeMilliseconds)
        assertEquals(Answer.Available(7), update.state.value.answer)
    }

    @Test
    fun `a dismissed hint comes back with the next version`() = runTest {
        answer = { 7 }
        val update = update()
        reopen()
        assertTrue(update.state.value.hint)
        update.dismiss()
        assertFalse(update.state.value.hint)
        assertEquals(listOf(7), saved)
        answer = { 8 }
        val later = update(dismissed = 7)
        runCurrent()
        assertTrue(later.state.value.hint)
    }

    @Test
    fun `a build from source never asks`() = runTest {
        fromStore = false
        val update = update()
        reopen()
        assertEquals(0, asked)
        assertEquals(Answer.NotFromStore, update.state.value.answer)
    }
}
