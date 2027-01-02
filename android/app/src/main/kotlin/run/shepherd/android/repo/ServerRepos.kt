package run.shepherd.android.repo

import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.server.RepoServer

/** The repositories of one server, and the settings of each one that was opened. Used from the main thread only. */
class ServerRepos(
    private val server: RepoServer,
    private val scope: CoroutineScope,
    /** Hears of every configuration that was read or saved here. */
    private val onConfig: (path: String, config: RepoConfig) -> Unit = { _, _ -> },
    private val now: () -> Long,
) {
    private val settings = mutableMapOf<String, RepoSettings>()
    private val secrets = mutableMapOf<String, RepoSecrets>()
    private val projects = mutableMapOf<String, RepoProject>()
    private val roles = mutableMapOf<Pair<String, String>, RepoRoles>()

    val list: RepoState<List<Repo>> =
        object : RepoState<List<Repo>>(scope) {
            override suspend fun fetch() = server.repos()
        }

    fun settings(path: String) = settings.getOrPut(path) { RepoSettings(path, server, scope, onConfig) }

    fun secrets(path: String) = secrets.getOrPut(path) { RepoSecrets(path, server, scope) }

    fun project(slug: String) = projects.getOrPut(slug) { RepoProject(slug, server, scope, now) }

    fun roles(slug: String, machine: String) = roles.getOrPut(slug to machine) { RepoRoles(slug, machine, server, scope) }
}
