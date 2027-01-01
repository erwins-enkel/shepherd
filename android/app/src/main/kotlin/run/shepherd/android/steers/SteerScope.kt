package run.shepherd.android.steers

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind

/** Which saved steers a session offers. Ported from `SteerScope` in `SteerLibrary.swift`. */
object SteerScope {
    fun barSteers(steers: List<ComposeSteer>, repoName: String?, provider: AgentProvider?): List<ComposeSteer> =
        steers.filter { it.inSteerBar && applies(it, repoName, provider) }

    /**
     * Those an issue can be started with. An epic has none: its run starts the issues in it, and a task of one's
     * own would get in its way.
     */
    fun issueSteers(steers: List<ComposeSteer>, item: UpNextItem, repos: List<Repo>): List<ComposeSteer> {
        if (item.kind == UpNextKind.epic && item.epicParent == null) return emptyList()
        val name = repos.firstOrNull { it.path == item.repoPath }?.name
        return steers.filter { it.onIssues && applies(it, name, provider = null) }
    }

    /**
     * What this server calls the repo of [session]. A session of a connected machine has a path of that machine,
     * so its project decides. Two checkouts of it could each have steers of their own; then it is neither.
     */
    fun repoName(session: Session, repos: List<Repo>): String? {
        if (session.host == null) return repos.firstOrNull { it.path == session.repoPath }?.name
        val slug = session.remoteSlug?.ifEmpty { null } ?: return null
        return repos.filter { it.remoteSlug.equals(slug, ignoreCase = true) }.singleOrNull()?.name
    }

    /** An empty list of repos or CLIs means all of them. A repo without a known name matches no list. */
    fun applies(steer: ComposeSteer, repoName: String?, provider: AgentProvider?): Boolean {
        val repos = steer.repos.orEmpty()
        if (repos.isNotEmpty() && repoName !in repos) return false
        val providers = steer.agentProviders.orEmpty()
        return provider == null || providers.isEmpty() || provider in providers
    }
}

/** How a steer is called on a button. */
val ComposeSteer.title: String
    get() = listOfNotNull(emoji?.takeIf { it.isNotEmpty() }, label).joinToString(" ")

/** The emoji alone with [iconsOnly], so that more fit next to each other. Without an emoji it stays the [title]. */
fun ComposeSteer.title(iconsOnly: Boolean): String = emoji?.takeIf { iconsOnly && it.isNotEmpty() } ?: title
