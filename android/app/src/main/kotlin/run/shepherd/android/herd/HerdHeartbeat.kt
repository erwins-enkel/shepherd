package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.SessionActivitySignal

/** The agent's tool use over the last eight minutes, oldest cell first (`HerdHeartbeat.swift`). */
object HerdHeartbeat {
    const val CELLS = 24
    const val CELL_MS = 20_000L

    data class Cell(val level: Int = 0, val error: Boolean = false, val newest: Boolean = false)

    fun cells(activity: SessionActivitySignal?, now: Long): List<Cell> {
        val errors = activity?.recentErrTs.orEmpty().toSet()
        val seen = activity?.recentTs.orEmpty().filter { it in 1..now && now - it < CELLS * CELL_MS }
        val newest = seen.maxOrNull()?.let { cellOf(it, now) }
        val byCell = seen.groupBy { cellOf(it, now) }
        return List(CELLS) { index ->
            val times = byCell[index].orEmpty()
            Cell(times.size.coerceAtMost(4), times.any { it in errors }, index == newest)
        }
    }

    private fun cellOf(time: Long, now: Long): Int = CELLS - 1 - ((now - time) / CELL_MS).toInt()

    /** What a screen reader says for all of them. */
    fun label(cells: List<Cell>): Int =
        when {
            cells.any { it.error } -> R.string.heartbeat_legend_error_label
            cells.any { it.level > 0 } -> R.string.heartbeat_legend_active_label
            else -> R.string.heartbeat_legend_idle_label
        }
}
