package run.shepherd.android.server

import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoConfigProjectWrite
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.api.models.RepoProjectPatch
import run.shepherd.android.api.models.RepoRolesPatch
import run.shepherd.android.api.models.RepoRolesResult
import run.shepherd.android.api.models.RepoSecret
import run.shepherd.android.api.models.RepoSecretWrite

/** What became of a save in the repository settings. Each is sent once. */
sealed interface RepoSave<out T> {
    data class Done<T>(val value: T) : RepoSave<T>

    /** Nothing was done. [reason] is what the server said. */
    data class Refused(val code: String?, val reason: String) : RepoSave<Nothing>

    /** The request never left. */
    data object Offline : RepoSave<Nothing>

    /**
     * It may have been done, or only in part: a branch pushed or a pull request opened before the server gave
     * up. [reason] is null when no usable answer came back.
     */
    data class Unclear(val reason: String? = null) : RepoSave<Nothing>
}

/**
 * The repositories of one server and their settings. A project is named by its remote slug and can have a
 * checkout on several machines.
 *
 * The reads throw [ServerProblemException], or [RefusedException] with Shepherd's own reason.
 */
interface RepoServer {
    /** With the hidden ones: here they can be shown again. */
    suspend fun repos(): List<Repo>

    suspend fun config(path: String): RepoConfig

    suspend fun saveConfig(path: String, patch: RepoConfigPatch): RepoSave<RepoConfig>

    suspend fun project(slug: String): RepoConfigProject

    /** Commits the rules from the machine [writer]. */
    suspend fun saveProject(slug: String, writer: String, patch: RepoProjectPatch): RepoSave<RepoConfigProjectWrite>

    suspend fun saveMachine(slug: String, machine: String, patch: RepoMachinePatch): RepoSave<RepoConfig>

    suspend fun roles(slug: String, machine: String): RepoRolesResult

    suspend fun saveRoles(slug: String, machine: String, patch: RepoRolesPatch): RepoSave<RepoRolesResult>

    /** Names and times. The server never sends a value. */
    suspend fun secrets(path: String): List<RepoSecret>

    suspend fun putSecret(path: String, name: String, value: String): RepoSave<Unit>

    suspend fun deleteSecret(path: String, name: String): RepoSave<Unit>
}

class RepoApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    private val onSignInExpired: () -> Unit,
) : RepoServer {
    override suspend fun repos() = reading { api.listRepos() }.repos

    override suspend fun config(path: String) = reading { api.getRepoConfig(path) }

    override suspend fun saveConfig(path: String, patch: RepoConfigPatch) = saving { once.putRepoConfig(path, patch) }

    override suspend fun project(slug: String) = reading { api.getRepoConfigProject(slug) }

    override suspend fun saveProject(slug: String, writer: String, patch: RepoProjectPatch) =
        saving { once.putRepoConfigProject(slug, writer, patch) }

    override suspend fun saveMachine(slug: String, machine: String, patch: RepoMachinePatch) =
        saving { once.putRepoConfigMachine(slug, machine, patch) }

    override suspend fun roles(slug: String, machine: String) = reading { api.getRepoConfigRoles(slug, machine) }

    override suspend fun saveRoles(slug: String, machine: String, patch: RepoRolesPatch) =
        saving { once.putRepoConfigRoles(slug, machine, patch) }

    override suspend fun secrets(path: String) = reading { api.getRepoSecrets(path) }.secrets

    override suspend fun putSecret(path: String, name: String, value: String) =
        // The request's own toString() shows the value, so nothing keeps it.
        saving({ once.putRepoSecret(path, RepoSecretWrite(name, value)) }, untouched = SECRETS_UNTOUCHED).done()

    override suspend fun deleteSecret(path: String, name: String) =
        saving({ once.deleteRepoSecret(path, name) }, untouched = SECRETS_UNTOUCHED).done()

    private fun RepoSave<*>.done(): RepoSave<Unit> =
        when (this) {
            is RepoSave.Done -> RepoSave.Done(Unit)
            is RepoSave.Refused -> this
            RepoSave.Offline -> RepoSave.Offline
            is RepoSave.Unclear -> this
        }

    private suspend fun <T> reading(request: suspend () -> Response<T>): T {
        val response = answer(request)
        if (response.isSuccessful) response.body()?.let { return it }
        val refusal = response.refusal() ?: throw ServerProblemException(ServerProblem.NotShepherd)
        if (response.code() == 401) onSignInExpired()
        throw RefusedException(refusal.error)
    }

    private suspend fun <T> saving(request: suspend () -> Response<T>): RepoSave<T> = saving(request, emptySet())

    /** [untouched]: the errors of 500 and above after which everything is as before. */
    private suspend fun <T> saving(request: suspend () -> Response<T>, untouched: Set<String>): RepoSave<T> {
        var partly: String? = null
        val result =
            written(
                onSignInExpired,
                request,
                onServerError = { refusal ->
                    if (refusal.code in PARTLY) partly = refusal.error
                    val neverSent = refusal.code == "machine_unreachable" && refusal.reason == "disconnected"
                    if (neverSent || refusal.error in untouched) Written.Refused(refusal.code, refusal.error) else null
                },
            )
        return when (result) {
            is Written.Done -> RepoSave.Done(result.value)
            is Written.Refused -> RepoSave.Refused(result.code, result.reason)
            Written.Offline -> RepoSave.Offline
            Written.Lost -> RepoSave.Unclear(partly)
        }
    }

    private companion object {
        /** The server pushes before it opens, changes or closes a pull request, and each of these can fail. */
        val PARTLY = setOf("repo_config_write_failed", "repo_roles_write_failed")

        val SECRETS_UNTOUCHED = setOf("unavailable", "agent secrets unavailable", "store-error")
    }
}
