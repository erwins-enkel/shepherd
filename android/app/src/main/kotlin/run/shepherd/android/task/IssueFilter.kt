package run.shepherd.android.task

import java.text.Collator
import run.shepherd.android.R
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.queues.RepoOverride

/**
 * Applies the operator's saved filter to the issues of one repo, as the server does for what could start next
 * (`src/issue-filter.ts`, `IssueFilter.swift`). What isn't known hides nothing.
 */
object IssueFilter {
    /** In this order. The one that leaves nothing is why the list is empty. */
    enum class Stage {
        Repo,
        Scope,
        Forks,
        HiddenLabels,
        Active,
        SubIssues,
        Blocked,
        Author,
        Labels,
    }

    /** What the rules need to know about the repo. [exception] replaces scope and forks for it. */
    data class About(
        val viewer: String? = null,
        val fork: Boolean = false,
        val exception: String? = null,
        val epics: Set<Long> = emptySet(),
        val subIssues: Set<Long> = emptySet(),
    )

    /** What the operator looks for right now. It isn't saved. */
    data class View(val author: String? = null, val labels: Set<String> = emptySet())

    data class Result(val issues: List<Issue>, val emptiedBy: Stage? = null)

    private const val ACTIVE = "shepherd:active"
    private val blocked = Regex("""\bblocked""", RegexOption.IGNORE_CASE)

    /** [filter] is null while it is unknown, and on a server without one. */
    fun apply(issues: List<Issue>, filter: IssueFilterSettings?, about: About, view: View = View()): Result {
        var left = issues
        for (stage in Stage.entries) {
            if (left.isEmpty()) break
            left = left.filterNot { hides(stage, it, filter, about, view) }
            if (left.isEmpty()) return Result(left, stage)
        }
        return Result(left)
    }

    private fun hides(stage: Stage, issue: Issue, filter: IssueFilterSettings?, about: About, view: View): Boolean {
        when (stage) {
            Stage.Author -> return view.author != null && issue.author != view.author
            Stage.Labels -> return !issue.labels.containsAll(view.labels)
            else -> if (filter == null) return false
        }
        // One this app doesn't know says nothing.
        val exception = RepoOverride.entries.firstOrNull { it.stored == about.exception }
        return when (stage) {
            Stage.Repo ->
                exception == RepoOverride.Hide ||
                    exception != null && outOfScope(issue, about.viewer, Scope.entries.first { it.value == exception.stored })
            Stage.Scope -> exception == null && outOfScope(issue, about.viewer, filter.scope)
            Stage.Forks ->
                exception == null &&
                    about.fork &&
                    (filter.forks == Forks.hide || filter.forks == Forks.own && about.viewer != null && !mine(issue, about.viewer))
            Stage.HiddenLabels -> issue.labels.any { label -> filter.hiddenLabels.any { it.equals(label, ignoreCase = true) } }
            Stage.Active -> filter.hideActive && ACTIVE in issue.labels
            // An epic can be a part of another one.
            Stage.SubIssues -> filter.hideSubIssues && issue.number in about.subIssues && issue.number !in about.epics
            Stage.Blocked -> filter.hideBlocked && issue.labels.any(::saysBlocked)
            Stage.Author,
            Stage.Labels -> false
        }
    }

    private fun mine(issue: Issue, viewer: String) = viewer in issue.assignees || issue.author == viewer

    private fun outOfScope(issue: Issue, viewer: String?, scope: Scope): Boolean =
        when {
            viewer == null || mine(issue, viewer) -> false
            scope == Scope.mine -> true
            else -> scope == Scope.mine_unassigned && issue.assignees.isNotEmpty()
        }

    private fun saysBlocked(label: String) = blocked.containsMatchIn(label)

    fun authors(issues: List<Issue>): List<String> = sorted(issues.mapNotNull { it.author })

    /** Without those the other rules are about. */
    fun labels(issues: List<Issue>, filter: IssueFilterSettings?): List<String> =
        sorted(issues.flatMap { it.labels }.filterNot { it == ACTIVE || filter?.hideBlocked == true && saysBlocked(it) })

    private fun sorted(names: List<String>) = names.distinct().sortedWith(Collator.getInstance()::compare)

    /** How many rules are set. An exception for the repo and whether it is a fork don't count (`IssueFilter.swift`). */
    fun count(filter: IssueFilterSettings?, viewer: String?, view: View): Int {
        val saved =
            filter?.run {
                listOf(
                        viewer != null && (scope == Scope.mine || scope == Scope.mine_unassigned),
                        forks == Forks.own || forks == Forks.hide,
                        hideActive,
                        hideSubIssues,
                        hideBlocked,
                    )
                    .count { it } + hiddenLabels.size
            } ?: 0
        return saved + view.labels.size + if (view.author == null) 0 else 1
    }

    /** Why [stage] left nothing. */
    fun reason(stage: Stage, filter: IssueFilterSettings?): Int =
        when (stage) {
            Stage.Repo -> R.string.android_newtask_filter_repo_exception
            Stage.Scope ->
                if (filter?.scope == Scope.mine) R.string.issues_filter_all_not_mine else R.string.issues_filter_all_assigned_to_others
            Stage.Forks -> R.string.issues_filter_all_forks
            Stage.HiddenLabels -> R.string.issues_filter_all_hidden_labels
            Stage.Active -> R.string.issues_filter_all_in_progress
            Stage.SubIssues -> R.string.issues_filter_all_sub_issues
            Stage.Blocked -> R.string.issues_filter_all_blocked
            Stage.Author,
            Stage.Labels -> R.string.issues_filter_no_match
        }
}
