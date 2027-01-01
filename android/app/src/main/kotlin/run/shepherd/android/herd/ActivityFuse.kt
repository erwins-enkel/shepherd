package run.shepherd.android.herd

import run.shepherd.android.api.models.SessionActivitySignal

/** What the fuse needs of a session's activity. */
data class FuseInput(
    /** Zero before the first activity. */
    val lastActivityTs: Long = 0,
    val recentTs: List<Long> = emptyList(),
    val recentErrTs: List<Long> = emptyList(),
) {
    companion object {
        fun of(activity: SessionActivitySignal?): FuseInput =
            if (activity == null) FuseInput() else FuseInput(activity.lastActivityTs, activity.recentTs, activity.recentErrTs)
    }
}

enum class FuseTone {
    /** No activity yet. */
    Starting,
    Empty,
    /** The newest tool call failed within the last minute. */
    Error,
    Quiet,
    Active,
}

data class FuseState(
    val tone: FuseTone,
    /** From 1 (just refilled) to 0 (stalled). */
    val level: Float,
    /** How strong the fill is. */
    val intensity: Float,
    /** Tool calls within the last minute. */
    val recent: Int,
    /** How long the light takes from one end to the other; 0 without a light. */
    val sweepMs: Int,
)

/** A bar that every activity of the agent refills and that burns down over eight minutes (`ui/src/lib/fuse.ts`). */
object ActivityFuse {
    /** As long as the server's stall threshold, so the fuse is empty when a session counts as stalled. */
    const val FUSE_MS = 8 * 60_000L
    const val RECENT_MS = 60_000L
    const val QUIET_BELOW = 0.25f
    const val SWEEP_BASE_MS = 2_800

    fun state(input: FuseInput, now: Long): FuseState {
        if (input.lastActivityTs == 0L) return FuseState(FuseTone.Starting, 0f, 0f, 0, 3_200)
        val level = (1 - (now - input.lastActivityTs) / FUSE_MS.toFloat()).coerceIn(0f, 1f)
        val calls = input.recentTs.filter { it > 0 }
        val recent = calls.count { now - it in 0 until RECENT_MS }
        val newest = calls.maxOrNull()
        val tone =
            when {
                level == 0f -> FuseTone.Empty
                newest != null && now - newest < RECENT_MS && newest in input.recentErrTs -> FuseTone.Error
                level < QUIET_BELOW -> FuseTone.Quiet
                else -> FuseTone.Active
            }
        return FuseState(tone, level, (0.55f + 0.15f * recent).coerceAtMost(1f), recent, sweepMs(tone, recent))
    }

    private fun sweepMs(tone: FuseTone, recent: Int): Int =
        when {
            tone == FuseTone.Empty -> 0
            tone == FuseTone.Quiet -> 4_200
            recent >= 4 -> 900
            recent >= 2 -> 1_400
            recent == 1 -> 2_000
            else -> SWEEP_BASE_MS
        }

    /** Where the light is on its way: to the right from 0 to 1, back from 1 to 2. Another tempo goes on from there. */
    fun advance(phase: Float, elapsedMs: Float, sweepMs: Int): Float = if (sweepMs <= 0) phase else (phase + elapsedMs / sweepMs) % 2

    /** From 0 (left end) to 1 (tip). */
    fun position(phase: Float): Float = if (phase <= 1) phase else 2 - phase
}
