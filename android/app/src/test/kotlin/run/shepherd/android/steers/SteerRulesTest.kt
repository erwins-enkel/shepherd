package run.shepherd.android.steers

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class SteerRulesTest {
    @Test
    fun `a steer needs a name, a prompt and a place`() {
        val good = steer("a")
        assertTrue(SteerRules.valid(good))
        for (bad in
            listOf(
                good.copy(label = " "),
                good.copy(text = "\n"),
                good.copy(label = "x".repeat(61)),
                good.copy(text = "x".repeat(4001)),
                good.copy(emoji = "x".repeat(9)),
                good.copy(inSteerBar = false, onIssues = false),
            )) assertFalse(SteerRules.valid(bad), "$bad")
        assertTrue(SteerRules.valid(good.copy(label = " ${"x".repeat(60)} ", emoji = "👩‍👩‍👧‍👦", inSteerBar = false, onIssues = true)))
    }

    @Test
    fun `a move passes the neighbour on the screen and keeps hidden ones in order`() {
        val all = listOf("a", "h1", "b", "h2", "c").map { steer(it) }
        fun moved(id: String, neighbour: String, after: Boolean) = SteerRules.moved(all, id, neighbour, after).ids()
        assertEquals(listOf("h1", "b", "a", "h2", "c"), moved("a", "b", after = true))
        assertEquals(listOf("a", "h1", "c", "b", "h2"), moved("c", "b", after = false))
        assertEquals(all.ids(), moved("a", "gone", after = true))
        assertEquals(all.ids(), moved("gone", "a", after = true))
    }
}
