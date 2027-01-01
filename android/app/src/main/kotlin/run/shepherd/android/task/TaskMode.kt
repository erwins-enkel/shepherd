package run.shepherd.android.task

/** What a task is for (`ComposeMode.swift`). */
enum class TaskMode {
    Code,
    Research,
    Epic,
    Plain;

    /** Shepherd writes a brief only for these. */
    val shaped: Boolean
        get() = this == Code || this == Epic

    /** Plan gate and autopilot guard only planned code. */
    val guarded: Boolean
        get() = this == Code

    companion object {
        private val design = Regex("""^/design(\s|$)""")

        /** Until the operator picks one. */
        fun of(prompt: String): TaskMode = if (design.containsMatchIn(prompt.trim())) Plain else Code
    }
}
