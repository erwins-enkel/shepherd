package run.shepherd.android.task

import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session

/** Which repository and base branch a new task starts from (`RepoRecency.swift`, `RepoBranchModel.swift`). */
object Repositories {
    const val RECENT = 5

    private val byName = compareBy(String.CASE_INSENSITIVE_ORDER, Repo::name)

    /** Path to the newest task start. The sessions cover tasks started since the repos were read. */
    fun lastUsed(repos: List<Repo>, sessions: List<Session>): Map<String, Long> {
        val listed = repos.mapTo(mutableSetOf()) { it.path }
        val used = repos.mapNotNull { repo -> repo.lastUsedAt?.let { repo.path to it } }
        val started = sessions.filter { it.repoPath in listed }.map { it.repoPath to it.createdAt }
        return (used + started).groupBy({ it.first }, { it.second }).mapValues { it.value.max() }
    }

    /** Those with a task start, newest first. */
    fun recent(repos: List<Repo>, sessions: List<Session>, limit: Int = RECENT): List<Repo> {
        val used = lastUsed(repos, sessions)
        return repos.filter { it.path in used }.sortedWith(compareByDescending<Repo> { used[it.path] }.then(byName)).take(limit)
    }

    fun alphabetical(repos: List<Repo>): List<Repo> = repos.sortedWith(byName)

    /** The one used last, else the first. */
    fun preselected(repos: List<Repo>, sessions: List<Session>): Repo? =
        recent(repos, sessions, 1).firstOrNull() ?: repos.firstOrNull()

    fun baseBranch(listing: BranchListing?): String =
        listing?.default ?: listing?.current ?: listing?.branches?.firstOrNull() ?: "main"

    /** The repo has no commit to start from. An unknown [status] never claims that. */
    fun baseMissing(listing: BranchListing?, status: BranchStatus?): Boolean =
        listing != null && listing.branches.isEmpty() && status != null && !status.localExists && !status.hasUpstream
}
