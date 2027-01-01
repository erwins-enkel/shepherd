package run.shepherd.android.commands

import run.shepherd.android.R

/** What letting go of the list does (`IOSPullStage.swift`). */
enum class PullStage(val label: Int) {
    Idle(R.string.mobile_pull_search),
    Search(R.string.mobile_release_search),
    Reload(R.string.mobile_release_reload);

    companion object {
        /** [distance] in dp. */
        fun of(distance: Float): PullStage =
            when {
                distance >= 144 -> Reload
                distance >= 64 -> Search
                else -> Idle
            }
    }
}

/** How far the list is pulled down. The farthest point of a pull counts, and only what a finger did. */
data class CommandPull(val distance: Float = 0f, val farthest: Float = 0f, val pulling: Boolean = false) {
    val stage: PullStage
        get() = PullStage.of(farthest)

    fun begin(): CommandPull = CommandPull(pulling = true)

    fun to(distance: Float): CommandPull {
        val now = distance.coerceAtLeast(0f)
        return copy(distance = now, farthest = if (pulling) maxOf(farthest, now) else farthest)
    }
}
