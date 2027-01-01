package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex

class ReadinessTest {
    @Test
    fun `the most pressing blocker is named`() {
        assertEquals(Blocker.Uploading, Readiness.blocker { it in setOf(Blocker.EmptyPrompt, Blocker.Uploading, Blocker.UploadFailed) })
        for ((index, blocker) in Blocker.entries.withIndex())
            assertEquals(blocker, Readiness.blocker { it.ordinal >= index })
        assertNull(Readiness.blocker { false })
    }

    @Test
    fun `a hold is likely from the threshold on, in either window`() {
        val on = globalSettings(hold = true)
        assertFalse(Readiness.holdLikely(on, usageLimits(79.9, 20.0), claude))
        assertTrue(Readiness.holdLikely(on, usageLimits(80.0, 20.0), claude))
        assertTrue(Readiness.holdLikely(on, usageLimits(20.0, 80.1), claude))
        val later = on.copy(usageHoldPct = 90.0)
        assertFalse(Readiness.holdLikely(later, usageLimits(85.0, null), claude))
        assertTrue(Readiness.holdLikely(later, usageLimits(90.0, null), claude))
    }

    @Test
    fun `no hold for Codex, while it is off or while nothing is known`() {
        val full = usageLimits(100.0, 100.0)
        assertFalse(Readiness.holdLikely(globalSettings(hold = true), full, codex))
        assertFalse(Readiness.holdLikely(globalSettings(hold = true), full, null))
        assertFalse(Readiness.holdLikely(globalSettings(hold = false), full, claude))
        assertFalse(Readiness.holdLikely(null, full, claude))
        assertFalse(Readiness.holdLikely(globalSettings(hold = true), null, claude))
        assertFalse(Readiness.holdLikely(globalSettings(hold = true), usageLimits(null, null), claude))
    }
}
