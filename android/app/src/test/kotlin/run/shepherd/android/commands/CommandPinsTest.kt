package run.shepherd.android.commands

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.task.FakePreferences

/** The pin cases of `IOSCommandBarTests.swift`. */
class CommandPinsTest {
    private val preferences = FakePreferences()
    private val a = UUID(0, 1)
    private val b = UUID(0, 2)

    private fun pins() = CommandPins(preferences)

    @Test
    fun `pins keep their order over a restart and can be undone`() {
        val pins = pins()
        assertEquals(CommandPins.Change.Pinned, pins.toggle("r:shepherd"))
        assertEquals(CommandPins.Change.Pinned, pins.toggle("c:servers"))
        assertEquals(listOf("r:shepherd", "c:servers"), pins().keys)
        assertEquals(CommandPins.Change.Unpinned, pins.toggle("r:shepherd"))
        assertEquals(listOf("c:servers"), pins().keys)
        assertEquals(CommandPins.Change.Unpinned, pins.toggle("c:servers"))
        assertTrue(pins().keys.isEmpty())
    }

    @Test
    fun `what can't be read is no pin`() {
        for (stored in listOf("garbage", "{}", "null", "42", "")) {
            preferences.values[CommandPins.KEY] = stored
            assertTrue(pins().keys.isEmpty(), stored)
        }
        preferences.values[CommandPins.KEY] = """[1, "", "r:a", "r:a", null, "l:All"]"""
        assertEquals(listOf("r:a", "l:All"), pins().keys)
        val many = List(12) { "r:$it" }
        preferences.values[CommandPins.KEY] = many.joinToString(",", "[", "]") { "\"$it\"" }
        assertEquals(many.take(9), pins().keys)
    }

    @Test
    fun `the tenth pin is refused, and pruning writes only when it drops one`() {
        val pins = pins()
        val session = "s:$a/gone"
        val keys = listOf(session) + List(8) { "r:$it" }
        for (key in keys) assertEquals(CommandPins.Change.Pinned, pins.toggle(key))
        val stored = preferences.values.toMap()
        assertEquals(CommandPins.Change.Full, pins.toggle("r:10"))
        assertEquals(keys, pins.keys)
        assertEquals(stored, preferences.values)
        preferences.values[CommandPins.KEY] = "untouched"
        pins.prune(CommandPinSources())
        assertEquals("untouched", preferences.values[CommandPins.KEY])
        pins.prune(CommandPinSources(mapOf(a to emptySet())))
        assertEquals(keys.drop(1), pins().keys)
    }

    @Test
    fun `a session's pin goes only when its server surely lacks it`() {
        val pin = "s:$a/missing"
        assertTrue(CommandPinSources().keeps(pin))
        val loaded = CommandPinSources(mapOf(a to setOf("local", "remote"), b to setOf("missing")))
        assertFalse(loaded.keeps(pin))
        for (kept in listOf("s:$a/local", "s:$a/remote", "s:$b/missing", "s:${UUID(0, 3)}/unknown", "r:missing", "l:All", "c:newTask", "c:nextNeedsYou", "c:servers", "c:shelve", "c:unshelve"))
            assertTrue(loaded.keeps(kept), kept)
        for (dropped in listOf("l:Removed", "c:removed", "d:docs", "s:no-server/x", "s:$a", "")) assertFalse(loaded.keeps(dropped), dropped)
        assertFalse(CommandPinSources(mapOf(a to emptySet())).keeps(pin))
    }
}
