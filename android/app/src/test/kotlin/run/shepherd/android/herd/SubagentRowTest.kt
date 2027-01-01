package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import run.shepherd.android.api.models.SubagentEntry

class SubagentRowTest {
    @Test
    fun `those at work come first, named by their task`() {
        val rows =
            SubagentRow.of(
                listOf(
                    SubagentEntry("a", "Explore", 0, 65_000, "  find it "),
                    SubagentEntry("b", "Plan", 0, null, " "),
                    SubagentEntry("c", "Explore", 5_000, null, "look"),
                )
            )
        assertEquals(listOf("Plan" to null, "look" to "Explore", "find it" to "Explore"), rows.map { it.title to it.type })
        assertEquals(listOf("1:01:01", "1:00:56", "1:05"), rows.map { it.duration(3_661_000) })
        assertEquals("0:00", rows[1].duration(now = 1_000))
    }
}
