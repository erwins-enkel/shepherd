package run.shepherd.android.push

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class PushDeskTest {
    private val a = UUID(0, 1)
    private val b = UUID(0, 2)
    private val phone = FakePhone()
    private val store = MemoryPush()
    private var now = 1_000_000L

    /** Each message may start the app anew. */
    private val desk
        get() = PushDesk(phone, store) { now }

    private val note = PushNote("t", "needs you", "s", "s", "mac")

    @Test
    fun `what two servers pass on shows once`() {
        desk.show(a, note)
        now += 119_000
        desk.show(b, note)
        assertEquals(1, phone.shown.size)
        // The next one of the same kind is news again.
        now += 2_000
        desk.show(b, note)
        assertEquals(2, phone.shown.size)
    }

    @Test
    fun `only the same words from another server are a repeat`() {
        desk.show(a, note)
        desk.show(a, note)
        desk.show(b, note.copy(body = "done"))
        desk.show(b, note.copy(tag = "ci:s"))
        desk.show(b, note.copy(instanceId = "other"))
        desk.show(b, note.copy(instanceId = ""))
        assertEquals(6, phone.shown.size)
    }

    @Test
    fun `the open session stays quiet, whichever server sends`() {
        val desk = desk
        desk.opened(a, "mac", "s")
        assertEquals(setOf("mac s", "$a s"), phone.cleared.toSet())
        desk.show(a, note)
        desk.show(b, note)
        assertTrue(phone.shown.isEmpty())
        // Another server's session with the same id.
        desk.show(b, note.copy(instanceId = "other"))
        assertEquals(1, phone.shown.size)
        desk.closed("s")
        desk.show(b, note)
        assertEquals(2, phone.shown.size)
    }

    @Test
    fun `without instance ids the sender decides`() {
        val desk = desk
        desk.opened(a, null, "s")
        desk.show(a, note)
        desk.show(b, note.copy(instanceId = ""))
        assertEquals(1, phone.shown.size)
    }

    @Test
    fun `a server needn't pass on what the others send themselves`() {
        desk.sends(a, "ia")
        desk.sends(b, "ib")
        assertEquals(listOf("ib"), desk.coveredFor(a, "ia"))
        // The same Shepherd under another address.
        assertEquals(emptyList(), desk.coveredFor(a, "ib"))
        desk.sends(b, null)
        assertEquals(emptyList(), desk.coveredFor(a, "ia"))
        val desk = desk
        repeat(70) { desk.sends(UUID.randomUUID(), "x$it") }
        assertEquals(64, desk.coveredFor(a, "ia").size)
    }
}
