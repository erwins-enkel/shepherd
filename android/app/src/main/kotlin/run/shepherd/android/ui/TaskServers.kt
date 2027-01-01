package run.shepherd.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.task.RepoChoice
import run.shepherd.android.task.RepoChoices
import run.shepherd.android.task.RepoSource

/** Takes the draft to another server, where its repository is at [repo]. */
class TaskMove(val to: ServerConnection, val repo: String, val machine: SessionHost?, val keepIssue: Boolean)

/** Where a new task can go: [current] is the server it is on now, one of [all] the connected ones. */
@Stable
class TaskServers(val current: ServerConnection, val all: List<ServerConnection>) {
    private val task = current.newTask

    val several: Boolean
        get() = all.size > 1

    /** The repositories of all servers as far as they were read. */
    val choices by derivedStateOf { RepoChoices.of(sources()) }

    /** The repository of the draft. */
    val choice: RepoChoice?
        get() = RepoChoices.at(choices, current.profile.id, task.draft.repo)

    /** The other servers that have it too and that [current] doesn't offer as a machine. */
    val others: List<ServerConnection>
        get() {
            val machines = task.runOn.machines.map { it.instanceId }.toSet()
            return RepoChoices.others(choice, current.profile.id, machines, sources()).mapNotNull { other -> all.firstOrNull { it.profile.id == other.server } }
        }

    private fun sources() =
        all.map {
            val feed = it.feed.state.value
            RepoSource(it.profile.id, it.profile.name, feed.live, it.identity.state.value?.instance, it.newTask.repos.value.orEmpty(), feed.herd.sessions)
        }

    /** Null when the draft stays here and only its repository changes. */
    fun moveFor(choice: RepoChoice): TaskMove? {
        val target = RepoChoices.route(choice, current.profile.id, sources())
        val to = all.firstOrNull { it.profile.id == target }?.takeIf { it != current } ?: return null
        return choice.paths[to.profile.id]?.let { TaskMove(to, it, machine = null, keepIssue = false) }
    }

    /** With [server] as the chosen machine, or it might send the task right back. */
    fun moveTo(server: ServerConnection): TaskMove? {
        val choice = choice ?: return null
        val repo = choice.paths[server.profile.id] ?: return null
        // Its platform isn't known here; the server says it once it is asked.
        val machine = server.identity.state.value?.let { SessionHost(it.instance, server.profile.name, InstancePlatform.unknown_default_open_api) }
        return TaskMove(server, repo, machine, keepIssue = choice.shared)
    }
}

/** Also reads which repositories the other servers have. */
@Composable
fun rememberTaskServers(current: ServerConnection, all: List<ServerConnection>): TaskServers {
    val instances = all.map { key(it.profile.id) { it.identity.state.collectAsStateWithLifecycle().value?.instance } }
    LaunchedEffect(current, all) { for (server in all) if (server != current) server.newTask.loadRepos() }
    return remember(current, all, instances) { TaskServers(current, all) }
}
