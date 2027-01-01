package run.shepherd.android.epics

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.EpicMode
import run.shepherd.android.api.models.EpicRun
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.task.RunConfig

/** How an epic runs, as the operator changes it (`IOSEpicSettings`). Null follows the repository. */
data class EpicSettings(
    val mode: EpicRunPatch.Mode,
    val provider: AgentProvider?,
    val model: String?,
    val effort: String?,
    val ignoreCeiling: Boolean,
    /** Where its children run. */
    val machine: String?,
) {
    constructor(run: EpicRun) :
        this(
            mode = if (run.mode == EpicMode.attended) EpicRunPatch.Mode.attended else EpicRunPatch.Mode.auto,
            provider = run.agentProvider,
            model = run.model,
            effort = run.effort,
            ignoreCeiling = run.ignoreUsageCeiling ?: false,
            machine = run.machine,
        )

    /** Another CLI has other models, and another model other efforts. What no longer fits is inherited. */
    fun fitting(mythosAvailable: Boolean): EpicSettings {
        if (provider == null) return copy(model = null, effort = null)
        val model = model?.takeIf { RunConfig.available(it, provider, mythosAvailable) }
        val effort = effort?.takeIf { it in RunConfig.efforts(provider, model ?: "default") }
        return copy(model = model, effort = effort)
    }

    /** Only what differs from [run]. The ceiling belongs to a run, so without one it can't be lifted. */
    fun patch(run: EpicRun, start: Boolean, running: Boolean): EpicRunPatch {
        val before = EpicSettings(run)
        val ceiling = (start || running) && ignoreCeiling
        return EpicRunPatch(
            mode = mode.takeIf { it != before.mode },
            status = EpicRunPatch.Status.running.takeIf { start },
            agentProvider = changed(before.provider?.value, provider?.value),
            model = changed(before.model, model),
            effort = changed(before.effort, effort),
            ignoreUsageCeiling = ceiling.takeIf { it != before.ignoreCeiling },
            machine = changed(before.machine, machine),
        )
    }

    /** Clearing a value takes an explicit null. */
    private fun changed(before: String?, after: String?): JsonElement? =
        if (before == after) null else after?.let(::JsonPrimitive) ?: JsonNull
}
