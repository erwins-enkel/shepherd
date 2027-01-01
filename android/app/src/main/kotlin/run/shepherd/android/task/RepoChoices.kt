package run.shepherd.android.task

import java.util.UUID
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session

/** One connected server and the repositories a task can run in there. */
data class RepoSource(
    val server: UUID,
    val name: String,
    val live: Boolean,
    /** Which Shepherd it is; null while that isn't known. */
    val instance: String?,
    val repos: List<Repo>,
    val sessions: List<Session>,
)

/** One repository, wherever it is. */
data class RepoChoice(
    val key: String,
    val name: String,
    /** Where it is on each server that has it. */
    val paths: Map<UUID, String>,
    /** The path as the first of these servers shows it. */
    val display: String,
    /** The newest task start on any of them. */
    val lastUsed: Long?,
) {
    /** It is the same project everywhere, not just the same name. */
    val shared: Boolean
        get() = key.startsWith(REMOTE)

    internal companion object {
        const val REMOTE = "remote:"
    }
}

/** The repositories of all connected servers as one list (`IOSMultiServerComposeSheet.swift`). */
object RepoChoices {
    private val byName = compareBy(String.CASE_INSENSITIVE_ORDER, RepoChoice::name).thenBy { it.key }

    /** Alphabetical. */
    fun of(sources: List<RepoSource>): List<RepoChoice> {
        val found = linkedMapOf<String, RepoChoice>()
        for (source in sources) {
            val used = Repositories.lastUsed(source.repos, source.sessions)
            val seen = mutableMapOf<String, Int>()
            for (repo in source.repos.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER, Repo::name).thenBy { it.path })) {
                // Another checkout of the same project on one server is a choice of its own.
                val nth = seen.merge(key(repo), 1, Int::plus)
                // Neither a directory nor a slug has two slashes in its name.
                val key = if (nth == 1) key(repo) else "${key(repo)}//$nth"
                val known = found[key]
                found[key] =
                    RepoChoice(
                        key,
                        known?.name ?: repo.name,
                        known?.paths.orEmpty() + (source.server to repo.path),
                        known?.display ?: repo.display,
                        listOfNotNull(known?.lastUsed, used[repo.path]).maxOrNull(),
                    )
            }
        }
        return found.values.sortedWith(byName)
    }

    private fun key(repo: Repo): String {
        val slug = repo.remoteSlug.orEmpty()
        return (if (slug.isEmpty()) "name:${repo.name}" else "${RepoChoice.REMOTE}${repo.remoteHost.orEmpty()}/$slug").lowercase()
    }

    /** Those with a task start, newest first. */
    fun recent(choices: List<RepoChoice>): List<RepoChoice> =
        choices.filter { it.lastUsed != null }.sortedWith(compareByDescending<RepoChoice> { it.lastUsed }.then(byName)).take(Repositories.RECENT)

    /** The one that is at [path] on [server]. A draft without a repository has none. */
    fun at(choices: List<RepoChoice>, server: UUID, path: String?): RepoChoice? =
        if (path == null) null else choices.firstOrNull { it.paths[server] == path }

    /** The server a task in [choice] goes to: [current] if it has the repository, else one that answers. */
    fun route(choice: RepoChoice, current: UUID, sources: List<RepoSource>): UUID? {
        if (current in choice.paths) return current
        val having = sources.filter { it.server in choice.paths }
        return (having.firstOrNull { it.live } ?: having.firstOrNull())?.server
    }

    /** The servers [choice] can move to from [current]. One of the [machines] offered there anyway isn't named twice. */
    fun others(choice: RepoChoice?, current: UUID, machines: Set<String>, sources: List<RepoSource>): List<RepoSource> =
        sources.filter { it.server != current && it.server in choice?.paths.orEmpty() && it.instance !in machines }
}
