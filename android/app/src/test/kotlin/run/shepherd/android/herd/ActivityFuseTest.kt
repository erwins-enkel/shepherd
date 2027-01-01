package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue
import run.shepherd.android.herd.ActivityFuse.FUSE_MS
import run.shepherd.android.herd.ActivityFuse.RECENT_MS
import run.shepherd.android.herd.ActivityFuse.SWEEP_BASE_MS

/** The cases of `ui/src/lib/fuse.test.ts`, and the way of the light. */
class ActivityFuseTest {
    private val now = 10_000_000L

    private fun fuse(last: Long = now, times: List<Long> = emptyList(), errors: List<Long> = emptyList()) =
        ActivityFuse.state(FuseInput(last, times, errors), now)

    private fun near(expected: Float, actual: Float) = assertEquals(expected, actual, 0.001f)

    @Test
    fun `it is starting before the first activity`() {
        assertEquals(FuseState(FuseTone.Starting, 0f, 0f, 0, 3_200), ActivityFuse.state(FuseInput.of(null), now))
        assertEquals(FuseTone.Starting, fuse(last = 0).tone)
    }

    @Test
    fun `it is full after activity and burns down evenly`() {
        assertEquals(1f, fuse().level)
        near(0.5f, fuse(now - FUSE_MS / 2).level)
    }

    @Test
    fun `a time in the future reads full and a very old one empty`() {
        assertEquals(1f, fuse(now + 60_000).level)
        assertEquals(0f, fuse(now - FUSE_MS * 3).level)
    }

    @Test
    fun `it is empty at eight minutes, when the server calls it stalled`() {
        assertEquals(480_000, FUSE_MS)
        assertEquals(FuseTone.Empty to 0f, fuse(now - 480_000).let { it.tone to it.level })
        assertEquals(FuseTone.Quiet, fuse(now - 479_999).tone)
    }

    @Test
    fun `it turns quiet after six minutes`() {
        assertEquals(FuseTone.Active, fuse(now - 360_000).tone)
        assertEquals(FuseTone.Quiet, fuse(now - 360_001).tone)
    }

    @Test
    fun `tool calls of the last minute make it stronger`() {
        val call = now - 1_000
        for ((count, intensity) in listOf(0 to 0.55f, 1 to 0.7f, 2 to 0.85f, 3 to 1f, 5 to 1f))
            near(intensity, fuse(times = List(count) { call }).intensity)
    }

    @Test
    fun `older tool calls, zero and the future don't count`() {
        assertEquals(0, fuse(times = listOf(now - RECENT_MS, 0, now + 5_000)).recent)
        assertEquals(1, fuse(times = listOf(now - RECENT_MS + 1)).recent)
    }

    @Test
    fun `a failure shows for a minute`() {
        val failed = now - RECENT_MS + 1
        assertEquals(FuseTone.Error, fuse(times = listOf(now - 70_000, failed), errors = listOf(failed)).tone)
        assertEquals(FuseTone.Active, fuse(times = listOf(now - RECENT_MS), errors = listOf(now - RECENT_MS)).tone)
    }

    @Test
    fun `a later success ends the error`() {
        val failed = now - 20_000
        assertEquals(FuseTone.Active, fuse(times = listOf(failed, now - 5_000), errors = listOf(failed)).tone)
    }

    @Test
    fun `the light is faster with more tool calls, slow when quiet and gone when empty`() {
        val tempos = listOf(0, 1, 2, 4).map { count -> fuse(times = List(count) { now - 1_000 }).sweepMs }
        assertEquals(SWEEP_BASE_MS, tempos.first())
        assertEquals(tempos.sortedDescending().distinct(), tempos)
        assertTrue(fuse(now - FUSE_MS * 9 / 10).sweepMs > SWEEP_BASE_MS)
        assertEquals(0, fuse(now - FUSE_MS).sweepMs)
    }

    @Test
    fun `the light turns at both ends`() {
        near(0.5f, ActivityFuse.position(ActivityFuse.advance(0f, 500f, 1_000)))
        near(0.75f, ActivityFuse.position(ActivityFuse.advance(1f, 250f, 1_000)))
        near(0.25f, ActivityFuse.position(ActivityFuse.advance(1.75f, 500f, 1_000)))
    }

    @Test
    fun `another tempo leaves the light where it is`() {
        val phase = ActivityFuse.advance(0f, 700f, 2_800)
        assertEquals(phase, ActivityFuse.advance(phase, 0f, 900))
        assertNotEquals(phase, ActivityFuse.advance(phase, 16f, 900))
        assertEquals(phase, ActivityFuse.advance(phase, 16f, 0))
    }
}
