package run.shepherd.android.repo

import java.util.UUID
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.HerdPartition

/** One project to set up. With a [slug] all its machines share the rules; without one it is a folder on one server. */
data class RepoTarget(val server: UUID, val name: String, val path: String?, val slug: String?)

/** One connected server with its repositories and the sessions of the machines connected to it. */
class TargetSource(val server: UUID, val repos: List<Repo>, val mirrored: List<Session>)

/** The list filters by name; settings belong to a project (`IOSRepoSettingsTarget.swift`). */
object RepoTargets {
    /** Each project called [name] once, through the first server that has it. */
    fun of(name: String, sources: List<TargetSource>): List<RepoTarget> {
        val own =
            sources.flatMap { source ->
                source.repos
                    .filter { HerdPartition.repoName(it.path) == name }
                    .map { RepoTarget(source.server, it.name, it.path, slug(it.remoteSlug)) }
            }
        // A mirrored session's path means nothing on this server, so only its project counts.
        val mirrored =
            sources.flatMap { source ->
                source.mirrored
                    .mapNotNull { slug(it.remoteSlug) }
                    .filter { it.substringAfterLast('/').equals(name, ignoreCase = true) }
                    .map { RepoTarget(source.server, name, null, it) }
            }
        return (own + mirrored).distinctBy { it.slug ?: (it.server to it.path) }
    }

    private fun slug(slug: String?): String? = slug?.ifEmpty { null }?.lowercase()
}
