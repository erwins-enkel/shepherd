package run.shepherd.android.queues

import java.text.Collator
import run.shepherd.android.R
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.api.models.IssueFilterSettingsPatch
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextFilterStats
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/**
 * The operator's own filter for what could start next (`IssueFilter.swift`, `IOSUpNextFilter.swift`). The server
 * keeps and applies it; this only describes and changes it.
 */
object IssueFilterRules {
    /** One for each rule that hides something. */
    fun chips(filter: IssueFilterSettings): List<Words> =
        listOfNotNull(
            when (filter.scope) {
                Scope.mine -> words(R.string.upnext_filter_chip_scope_mine)
                Scope.mine_unassigned -> words(R.string.upnext_filter_chip_scope_mine_unassigned)
                else -> null
            },
            when (filter.forks) {
                Forks.own -> words(R.string.upnext_filter_chip_forks_own)
                Forks.hide -> words(R.string.upnext_filter_chip_forks_hide)
                else -> null
            },
        ) + filter.hiddenLabels.map { words(R.string.upnext_filter_chip_label, it) }

    fun hides(filter: IssueFilterSettings, label: String): Boolean = filter.hiddenLabels.any { it.equals(label, ignoreCase = true) }

    /** As the server compares them: upper and lower case are the same. */
    fun toggled(filter: IssueFilterSettings, label: String): IssueFilterSettings =
        filter.copy(
            hiddenLabels =
                if (hides(filter, label)) filter.hiddenLabels.filterNot { it.equals(label, ignoreCase = true) }
                else filter.hiddenLabels + label
        )

    /** What this screen can change, as it is without the operator's choice. */
    fun reset(filter: IssueFilterSettings): IssueFilterSettings =
        filter.copy(scope = Scope.mine_unassigned, forks = Forks.all, hiddenLabels = emptyList())

    /** Only what differs, so that what another device changed meanwhile stays. */
    fun patch(from: IssueFilterSettings, to: IssueFilterSettings): IssueFilterSettingsPatch =
        IssueFilterSettingsPatch(
            scope = IssueFilterSettingsPatch.Scope.entries.firstOrNull { to.scope != from.scope && it.value == to.scope.value },
            forks = IssueFilterSettingsPatch.Forks.entries.firstOrNull { to.forks != from.forks && it.value == to.forks.value },
            hiddenLabels = to.hiddenLabels.takeIf { it != from.hiddenLabels },
        )

    /** How many issues it hides among those shown. */
    fun hidden(stats: UpNextFilterStats?, repos: Set<String>): Long =
        when {
            stats == null -> 0
            repos.isEmpty() -> stats.hiddenCount
            else -> repos.sumOf { stats.hiddenByRepo[it] ?: 0 }
        }

    /** What hides them. The server counts this for all repositories together only. */
    fun reasons(stats: UpNextFilterStats?, repos: Set<String>): List<Words> {
        if (stats == null || repos.isNotEmpty()) return emptyList()
        val by = stats.hiddenBy
        return listOf(
                R.string.upnext_filter_empty_by_scope to by.scope,
                R.string.upnext_filter_empty_by_forks to by.forks,
                R.string.upnext_filter_empty_by_labels to by.labels,
                R.string.upnext_filter_empty_by_repo to (by.repo ?: 0),
            )
            .filter { (_, count) -> count > 0 }
            .map { (text, count) -> words(text, count) }
    }

    /** The labels in the list, and those that are hidden and therefore aren't in it. */
    fun labelOptions(snapshot: UpNextCachedSnapshot?, hidden: List<String>): List<String> =
        (hidden + items(snapshot).flatMap { it.labels })
            .filter { !it.equals("shepherd:priority", ignoreCase = true) || it in hidden }
            .distinctBy { it.lowercase() }
            .sortedWith(Collator.getInstance()::compare)

    fun forkRepos(snapshot: UpNextCachedSnapshot?): List<String> =
        items(snapshot).filter { it.fromFork == true }.map { it.repoLabel }.distinct().sortedWith(Collator.getInstance()::compare)

    /** Whose issue it is in a repository that is a fork. */
    fun forkTag(item: UpNextItem): Words? =
        when {
            item.fromFork != true -> null
            item.mine == true -> words(R.string.upnext_filter_tag_fork)
            else -> words(R.string.upnext_filter_tag_upstream)
        }

    private fun items(snapshot: UpNextCachedSnapshot?) = snapshot?.sections.orEmpty().flatMap { it.items }
}
