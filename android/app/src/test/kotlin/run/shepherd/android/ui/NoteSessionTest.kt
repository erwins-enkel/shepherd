package run.shepherd.android.ui

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.push.NoteTarget

class NoteSessionTest {
    private val a = UUID(0, 1)
    private val b = UUID(0, 2)
    private val servers = listOf(NoteServer(a, "ia", setOf("s")), NoteServer(b, "ib", setOf("s")))

    @Test
    fun `a notification opens its session on the server that sent it`() {
        assertEquals(SessionKey(b, "s"), noteSession(NoteTarget(b, "s", "ib"), servers))
        // An older server doesn't say whose session it is.
        assertEquals(SessionKey(b, "s"), noteSession(NoteTarget(b, "s"), servers))
    }

    @Test
    fun `one that was passed on opens where the session is, if that server has it`() {
        assertEquals(SessionKey(b, "s"), noteSession(NoteTarget(a, "s", "ib"), servers))
        // Connected, but its list never came.
        assertEquals(SessionKey(a, "s"), noteSession(NoteTarget(a, "s", "ib"), listOf(servers[0], NoteServer(b, "ib", emptySet()))))
        assertEquals(SessionKey(a, "s"), noteSession(NoteTarget(a, "s", "mac"), servers))
    }

    @Test
    fun `an alert without a session or from an unknown server leads nowhere`() {
        assertNull(noteSession(NoteTarget(a, null, "ia"), servers))
        assertNull(noteSession(NoteTarget(UUID(0, 9), "s"), servers))
    }
}
