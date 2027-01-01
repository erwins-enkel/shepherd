package run.shepherd.android.task

import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SandboxProfile

/** What a task may reach on the computer it runs on (`ComposeRepoGuards.swift`). */
object Sandbox {
    /** To choose from, the least confined first. */
    val profiles = listOf(SandboxProfile.trusted, SandboxProfile.standard, SandboxProfile.autonomous)

    /** A task that reads the web can't be autonomous: that profile blocks it. */
    fun offers(profile: SandboxProfile, mode: TaskMode): Boolean =
        profile != SandboxProfile.autonomous || (mode != TaskMode.Research && mode != TaskMode.Epic)

    /** What the task runs in when the operator picks nothing. Null while that is unknown. */
    fun inherited(repo: RepoConfig?, mode: TaskMode): SandboxProfile? {
        val profile = profiles.firstOrNull { it.value == repo?.sandboxProfile } ?: repo?.sandboxDefaultProfile
        return picked(profile, mode)
    }

    /** What becomes of a pick. One the mode doesn't allow stays as confined as it can be, as on the server. */
    fun picked(pick: SandboxProfile?, mode: TaskMode): SandboxProfile? =
        pick?.takeIf { it in profiles }?.let { if (offers(it, mode)) it else SandboxProfile.standard }
}
