package run.shepherd.android.repo

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.task.RunConfig

const val INHERIT = "inherit"

/** The repository has no forge: branches are merged on the machine itself. */
val RepoConfig.localOnly: Boolean
    get() = repoMode == "lightweight"

/** How finished pull requests land. The server keeps it in two fields. */
enum class MergeMode(@StringRes val label: Int) {
    Manual(R.string.reposettings_merge_mode_manual),
    Draft(R.string.reposettings_merge_mode_draft),
    Auto(R.string.automation_automerge_name),
}

enum class AutonomyLevel(@StringRes val label: Int, @StringRes val explanation: Int, val needsForge: Boolean) {
    OnCall(R.string.reposettings_autonomy_oncall, R.string.reposettings_autonomy_oncall_desc, false),
    Review(R.string.reposettings_autonomy_review, R.string.reposettings_autonomy_review_desc, false),
    Backlog(R.string.reposettings_autonomy_backlog, R.string.reposettings_autonomy_backlog_desc, true),
    Full(R.string.reposettings_autonomy_full, R.string.reposettings_autonomy_full_desc, true),
}

enum class AutonomyStep(@StringRes val label: Int) {
    Pickup(R.string.reposettings_chain_pickup),
    Plan(R.string.reposettings_chain_plan),
    Stops(R.string.reposettings_chain_stops),
    Review(R.string.reposettings_chain_review),
    Fix(R.string.reposettings_chain_fix),
    Merge(R.string.reposettings_chain_merge),
}

/** What the settings of a repository come to (`RepoSettingsForm.swift`). */
object RepoSettingsForm {
    /** Draft wins over an auto-merge beside it, as on the server. */
    fun mergeMode(draft: Boolean, auto: Boolean): MergeMode =
        if (draft) MergeMode.Draft else if (auto) MergeMode.Auto else MergeMode.Manual

    /** A local-only repository has no draft pull requests, so a stored draft means that you merge. */
    fun effectiveMergeMode(config: RepoConfig): MergeMode {
        val mode = mergeMode(config.draftMode, config.autoMergeEnabled)
        return if (mode == MergeMode.Draft && config.localOnly) MergeMode.Manual else mode
    }

    /** Always both fields, so that one save switches cleanly. */
    fun mergePatch(mode: MergeMode) =
        RepoConfigPatch(autoMergeEnabled = mode == MergeMode.Auto, draftMode = mode == MergeMode.Draft)

    /** Exactly these six fields: the plan gate and the sandbox stay as they are. */
    fun autonomyPatch(level: AutonomyLevel) =
        RepoConfigPatch(
            criticEnabled = level != AutonomyLevel.OnCall,
            autoAddressEnabled = level != AutonomyLevel.OnCall,
            autopilotEnabled = level != AutonomyLevel.OnCall,
            autoDrainEnabled = level.needsForge,
            autoMergeEnabled = level == AutonomyLevel.Full,
            draftMode = false,
        )

    /** Null for a mix that is none of the levels. Goes by what takes effect, not by what is stored. */
    fun autonomyLevel(config: RepoConfig): AutonomyLevel? =
        AutonomyLevel.entries.firstOrNull { level ->
            val patch = autonomyPatch(level)
            config.criticEnabled == patch.criticEnabled &&
                shepherdHandles(AutonomyStep.Fix, config) == patch.autoAddressEnabled &&
                config.autopilotEnabled == patch.autopilotEnabled &&
                shepherdHandles(AutonomyStep.Pickup, config) == patch.autoDrainEnabled &&
                effectiveMergeMode(config) == if (level == AutonomyLevel.Full) MergeMode.Auto else MergeMode.Manual
        }

    fun shepherdHandles(step: AutonomyStep, config: RepoConfig): Boolean =
        when (step) {
            AutonomyStep.Pickup -> config.autoDrainEnabled && !config.localOnly
            AutonomyStep.Plan -> config.planGateEnabled
            AutonomyStep.Stops -> config.autopilotEnabled
            AutonomyStep.Review -> config.criticEnabled
            AutonomyStep.Fix -> config.autoAddressEnabled && config.criticEnabled
            AutonomyStep.Merge -> effectiveMergeMode(config) == MergeMode.Auto
        }

    /** Null while the repository follows a [global] setting that isn't known. */
    fun effectiveProvider(config: RepoConfig, global: AgentProvider?): AgentProvider? =
        RunConfig.pinnedProvider(config.agentProvider) ?: global

    val efforts = listOf(INHERIT, "default") + RunConfig.efforts

    private val sandboxProfiles = listOf("trusted", "standard", "autonomous")
    val sandboxes = listOf(INHERIT) + sandboxProfiles

    fun shownSandbox(config: RepoConfig): String = config.sandboxProfile.takeIf { it in sandboxProfiles } ?: INHERIT

    /** Null while an inherited one isn't known. */
    fun effectiveSandbox(config: RepoConfig): String? =
        shownSandbox(config).takeIf { it != INHERIT }
            ?: config.sandboxDefaultProfile?.takeIf { it != SandboxProfile.unknown_default_open_api }?.value

    /** Nothing checks a pull request before it merges, and nobody said that this is fine. */
    fun unchecked(config: RepoConfig): Boolean = config.noPrCi == true && !config.mergeWithoutCi && !config.localOnly

    /** Automatic work stops at the first start that nobody attends. */
    fun haltsAtSandbox(config: RepoConfig): Boolean = !config.localOnly && effectiveSandbox(config) == "standard"

    /** What is worth a warning in a list of repositories. */
    fun hints(config: RepoConfig): List<Int> =
        listOfNotNull(
            R.string.automation_no_pr_ci_title.takeIf { unchecked(config) },
            R.string.reposettings_autonomy_sandbox_halt.takeIf { config.autoDrainEnabled && haltsAtSandbox(config) },
        )
}
