package run.shepherd.android.repo

import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.server.RepoServer

/** The settings of one repository on one server. Each change is saved at once (`IOSRepoSettingsControl.swift`). */
class RepoSettings(
    val path: String,
    private val server: RepoServer,
    scope: CoroutineScope,
    private val onConfig: (String, RepoConfig) -> Unit = { _, _ -> },
) : RepoState<RepoConfig>(scope) {
    override suspend fun fetch() = server.config(path)

    override fun adopted(value: RepoConfig) = onConfig(path, value)

    fun save(patch: RepoConfigPatch) = save({ server.saveConfig(path, patch) }) { adopt(it) }

    /** The machine's own fields have the same names in both requests. */
    fun saveMachine(patch: RepoMachinePatch) = save(fromFields<RepoConfigPatch>(jsonFields(patch)))

    fun select(level: AutonomyLevel) {
        if (value?.localOnly == true && level.needsForge) return
        save(RepoSettingsForm.autonomyPatch(level))
    }
}
