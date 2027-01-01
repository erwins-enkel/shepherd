package run.shepherd.android

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** `IOSQuickActionsTests.swift`, and what its New Task sheet relies on. */
class QuickActionsTest {
    private val actions = QuickActions()

    @Test
    fun `an unknown action is ignored, and leaving the app drops the pending one`() {
        assertFalse(actions.receive("run.shepherd.android.UNKNOWN"))
        assertFalse(actions.receive(null))
        assertNull(actions.pending)
        assertTrue(actions.receive(QuickAction.DictateTask.action))
        assertEquals(QuickAction.DictateTask, actions.pending)
        actions.reset()
        assertNull(actions.pending)
        actions.opened()
        assertFalse(actions.dictationRequested)
    }

    @Test
    fun `a recording is asked for once, and only when it can start`() {
        actions.receive(QuickAction.DictateTask.action)
        assertFalse(actions.consumeDictation(true), "New Task isn't open yet")
        actions.opened()
        assertNull(actions.pending)
        assertFalse(actions.consumeDictation(false))
        assertTrue(actions.consumeDictation(true))
        assertFalse(actions.consumeDictation(true))
    }

    @Test
    fun `new task asks for no recording`() {
        actions.receive(QuickAction.DictateTask.action)
        actions.opened()
        actions.receive(QuickAction.NewTask.action)
        actions.opened()
        assertFalse(actions.consumeDictation(true))
    }

    @Test
    fun `closing new task and leaving the app drop the recording`() {
        for (end in listOf(actions::closed, actions::reset)) {
            actions.receive(QuickAction.DictateTask.action)
            actions.opened()
            end()
            assertFalse(actions.consumeDictation(true))
        }
    }
}
