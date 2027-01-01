package run.shepherd.android.task

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.UsageLimits

/** Why a task can't start, the most pressing first (`ComposeReadiness.swift`). */
enum class Blocker {
    Starting,
    Uploading,
    UploadFailed,
    Repairing,
    NoRepo,
    /** The repo's defaults are still being read, so the screen doesn't show yet what would start. */
    Loading,
    BaseMissing,
    EmptyPrompt,
    /** The operator has to say what the task needs. */
    RequirementsUnclear,
    /** They decide where the task runs, and are still being read. */
    RequirementsPending,
}

object Readiness {
    /** The most pressing of the blockers that apply. */
    fun blocker(applies: (Blocker) -> Boolean): Blocker? = Blocker.entries.firstOrNull(applies)

    /** Whether the server would hold the task back until the usage resets. */
    fun holdLikely(settings: Settings?, limits: UsageLimits?, provider: AgentProvider?): Boolean =
        provider == AgentProvider.claude &&
            settings?.usageHoldEnabled == true &&
            maxOf(limits?.session5h?.pct ?: 0.0, limits?.week?.pct ?: 0.0) >= holdAt(settings)

    /** From which usage on the server holds tasks back, in percent. */
    fun holdAt(settings: Settings): Double = settings.usageHoldPct ?: 80.0
}
