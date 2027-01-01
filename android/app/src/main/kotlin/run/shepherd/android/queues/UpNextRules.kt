package run.shepherd.android.queues

import androidx.annotation.StringRes
import java.text.Collator
import run.shepherd.android.R
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextSection
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** How the operator sorts what could start next. [stored] is what is kept of the choice. */
enum class UpNextSort(val stored: String, @StringRes val label: Int) {
    Recommended("recommended", R.string.upnext_sort_recommended),
    Newest("newest", R.string.upnext_sort_newest),
    Oldest("oldest", R.string.upnext_sort_oldest),
    TitleAscending("title-asc", R.string.upnext_sort_title_asc),
    TitleDescending("title-desc", R.string.upnext_sort_title_desc);

    /** Orders by what was sorted by; equal ones are left to the caller. */
    fun <T> comparator(createdAt: (T) -> Long, title: (T) -> String): Comparator<T> {
        val collator = Collator.getInstance()
        return when (this) {
            Recommended -> Comparator { _, _ -> 0 }
            Newest -> compareByDescending(createdAt)
            Oldest -> compareBy(createdAt)
            TitleAscending -> Comparator { a, b -> collator.compare(title(a), title(b)) }
            TitleDescending -> Comparator { a, b -> collator.compare(title(b), title(a)) }
        }
    }

    companion object {
        fun of(stored: String?): UpNextSort = entries.firstOrNull { it.stored == stored } ?: Newest
    }
}

data class UpNextGroup(
    val id: String,
    val title: Words,
    val items: List<UpNextItem>,
    /** What the server has in all. It may list fewer. */
    val totalCount: Long,
    val cap: Int,
) {
    fun shown(expanded: Boolean): List<UpNextItem> = if (expanded) items else items.take(cap)
}

/** What could start next, as the server recommends it (`UpNextState.swift`). */
object UpNextRules {
    enum class Phase {
        /** The server wasn't heard yet. */
        Loading,

        /** The server answered, but hasn't worked out any recommendations so far. */
        Waiting,
        Failed,
        Empty,
        Ready,
    }

    fun key(item: UpNextItem): String = key(item.repoPath, item.number)

    fun key(repo: String, number: Long): String = "$repo#$number"

    /** What is there is shown, whatever became of the last read. */
    fun phase(snapshot: UpNextCachedSnapshot?, loaded: Boolean, failed: Boolean, hasRows: Boolean): Phase =
        when {
            hasRows -> Phase.Ready
            failed || snapshot != null && snapshot.failedRepoCount > 0 && snapshot.sections.isEmpty() -> Phase.Failed
            !loaded -> Phase.Loading
            snapshot == null -> Phase.Waiting
            else -> Phase.Empty
        }

    /** Without what the row already says with a badge of its own. */
    fun labels(item: UpNextItem): List<String> =
        item.labels.filter { it != "shepherd:priority" && !(item.kind == UpNextKind.epic && it == "epic") }

    /** Repositories that were left out because nothing of theirs is known yet. */
    fun coldSkipped(snapshots: List<UpNextCachedSnapshot?>): Words? {
        val count = snapshots.sumOf { it?.coldSkippedCount ?: 0 }
        return when {
            count <= 0 -> null
            count == 1L -> words(R.string.upnext_cold_skipped_one)
            else -> words(R.string.upnext_cold_skipped, count)
        }
    }

    /** No [repos] means all of them. */
    fun groups(snapshot: UpNextCachedSnapshot?, sort: UpNextSort, repos: Set<String> = emptySet()): List<UpNextGroup> {
        val sections = snapshot?.sections.orEmpty().mapNotNull { within(it, repos) }
        if (sort == UpNextSort.Recommended)
            return sections.map { section ->
                val priority = section.kind == UpNextSection.Kind.priority
                val name = section.repoLabel ?: HerdPartition.repoName(section.repoPath.orEmpty())
                UpNextGroup(
                    if (priority) PRIORITY else groupId(section.repoPath.orEmpty()),
                    if (priority) words(R.string.upnext_priority_section) else Words.Plain(name),
                    section.items,
                    section.totalCount,
                    cap(priority),
                )
            }
        val order = order(sort)
        val (priority, normal) = sections.flatMap { it.items }.partition { it.priority }
        return listOf(
                UpNextGroup(PRIORITY, words(R.string.upnext_priority_section), priority.sortedWith(order), priority.size.toLong(), cap(true)),
                UpNextGroup("normal", words(R.string.upnext_normal_section), normal.sortedWith(order), normal.size.toLong(), cap(false)),
            )
            .filter { it.items.isNotEmpty() }
    }

    const val PRIORITY = "priority"

    /** The group of one repository. */
    fun groupId(repo: String): String = "repo:$repo"

    /** For every sort but [UpNextSort.Recommended], where the server decides. */
    fun order(sort: UpNextSort): Comparator<UpNextItem> {
        val collator = Collator.getInstance()
        return sort
            .comparator(UpNextItem::createdAt, UpNextItem::title)
            .thenComparing { a, b -> collator.compare(a.repoLabel, b.repoLabel) }
            .thenComparing { a, b -> collator.compare(a.repoPath, b.repoPath) }
            .thenComparing(compareBy { it.number })
    }

    private fun cap(priority: Boolean) = if (priority) 10 else 5

    /** The priority section mixes repositories, so it is counted anew. */
    private fun within(section: UpNextSection, repos: Set<String>): UpNextSection? {
        if (repos.isEmpty()) return section
        if (section.kind == UpNextSection.Kind.repo) return section.takeIf { it.repoPath in repos }
        val items = section.items.filter { it.repoPath in repos }
        return section.copy(items = items, totalCount = items.size.toLong()).takeIf { items.isNotEmpty() }
    }
}
