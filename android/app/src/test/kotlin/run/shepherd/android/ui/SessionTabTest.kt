package run.shepherd.android.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.session
import run.shepherd.android.plan.gate
import run.shepherd.android.plan.planning

class SessionTabTest {
    @Test
    fun `only a session with a plan has the plan tab`() {
        assertEquals(listOf(SessionTab.Chat, SessionTab.Activity, SessionTab.PullRequest, SessionTab.Info), SessionTab.of(session(), null))
        assertEquals(SessionTab.entries.toList(), SessionTab.of(planning(), null))
        assertEquals(SessionTab.entries.toList(), SessionTab.of(session(), gate()))
        val shell = session().copy(terminal = true)
        assertEquals(listOf(SessionTab.Activity, SessionTab.PullRequest, SessionTab.Info), SessionTab.of(shell, null))
    }

    @Test
    fun `a session opens on the plan only when that needs a decision`() {
        assertEquals(SessionTab.Plan, SessionTab.first(planning(), gate()))
        assertEquals(SessionTab.Chat, SessionTab.first(planning(SessionStatus.running), null))
        assertEquals(SessionTab.Activity, SessionTab.first(session().copy(terminal = true), null))
    }
}
