package run.shepherd.android.queues

import java.util.UUID
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.herd.Words

/**
 * One connected server in a list of several. [name] is null when it is the only one. [paths] are those of the
 * picked repository there; none means all.
 */
class QueueSource(val server: UUID, val name: String?, val queues: ServerQueues, val paths: Set<String>) {
    /** Two servers may have the same session, task or repository. */
    fun key(row: String): String = "$server $row"

    fun shows(repoPath: String): Boolean = paths.isEmpty() || repoPath in paths
}

/** Something of one server in a list of several. */
data class From<S, T>(val source: S, val value: T)

/** What one server recommends. [repos] are the paths of the picked repository there; none means all. */
class Offer<S>(val source: S, val snapshot: UpNextCachedSnapshot?, val repos: Set<String> = emptySet())

data class MergedGroup<S>(
    val id: String,
    val title: Words,
    val items: List<From<S, UpNextItem>>,
    /** What the servers have in all. They may list fewer. */
    val totalCount: Long,
    val cap: Int,
) {
    /** What is [selected] shows in any case: nothing is started that can't be seen. */
    fun shown(expanded: Boolean, selected: (From<S, UpNextItem>) -> Boolean = { false }): List<From<S, UpNextItem>> =
        if (expanded) items else items.filterIndexed { index, item -> index < cap || selected(item) }
}

data class MergedPrs<S>(val band: UpNextPrBand, val prs: List<From<S, UpNextPr>>)

/**
 * The queues of several servers as one list (`IOSMergedQueueRows.swift`, `IOSMergedSessionPresentation.swift`).
 * Equal rows keep the order of the servers. With one server the lists are that server's own.
 */
object MergedQueues {
    fun <S> issues(offers: List<Offer<S>>, sort: UpNextSort): List<MergedGroup<S>> {
        val groups =
            offers
                .flatMap { offer -> UpNextRules.groups(offer.snapshot, sort, offer.repos).map { From(offer.source, it) } }
                .groupBy { it.value.id }
                .map { (id, parts) ->
                    val first = parts.first().value
                    val items = parts.flatMap { part -> part.value.items.map { From(part.source, it) } }
                    MergedGroup(id, first.title, items, parts.sumOf { it.value.totalCount }, first.cap)
                }
                .sortedBy { it.id != UpNextRules.PRIORITY }
        val repos = groups.map { it.id }
        return groups.map { group ->
            // One server's own order says more than what can be worked out here.
            if (group.items.distinctBy { it.source }.size < 2) group
            else {
                val order =
                    when {
                        sort != UpNextSort.Recommended -> UpNextRules.order(sort)
                        group.id == UpNextRules.PRIORITY ->
                            compareBy<UpNextItem> { item -> repos.indexOf(UpNextRules.groupId(item.repoPath)).let { if (it < 0) Int.MAX_VALUE else it } }
                                .then(oldest)
                        else -> compareBy<UpNextItem> { rank(it.kind) }.then(oldest)
                    }
                group.copy(items = group.items.sortedWith { a, b -> order.compare(a.value, b.value) })
            }
        }
    }

    private val oldest = compareBy(UpNextItem::createdAt, UpNextItem::number, UpNextItem::repoPath)

    /** As the server ranks them within a repository (`up-next-core.ts`). */
    private fun rank(kind: UpNextKind): Int =
        when (kind) {
            UpNextKind.epic -> 0
            UpNextKind.bug -> 1
            else -> 2
        }

    /** The pull requests of each offer that wait for the operator. */
    fun <S> pullRequests(offers: List<Offer<S>>, sort: UpNextSort): List<MergedPrs<S>> {
        val order = sort.comparator(UpNextPr::createdAt, UpNextPr::title)
        return offers
            .flatMap { offer ->
                UpNextPrRules.groups(UpNextPrRules.known(offer.snapshot), sort, offer.repos).map { From(offer.source, it) }
            }
            .groupBy { it.value.band }
            .toSortedMap()
            .map { (band, parts) ->
                val prs = parts.flatMap { part -> part.value.prs.map { From(part.source, it) } }
                MergedPrs(band, prs.sortedWith { a, b -> order.compare(a.value, b.value) })
            }
    }

    /** The last one first. */
    fun <S> finished(sessions: List<From<S, Session>>): List<From<S, Session>> =
        sessions.sortedWith(compareByDescending<From<S, Session>> { DoneRules.finishedAt(it.value) }.thenBy { it.value.id })

    /** What was merged last first. */
    fun <S> owed(records: List<From<S, PostMergeSteps>>): List<From<S, PostMergeSteps>> =
        records.sortedByDescending { it.value.createdAt }

    /**
     * The servers that owe an answer: what the others have isn't all there is. Only when there are none, and no
     * rows either, is the list empty.
     */
    fun <S> missing(phases: List<From<S, UpNextRules.Phase>>): List<From<S, UpNextRules.Phase>> =
        phases.filter { it.value != UpNextRules.Phase.Ready && it.value != UpNextRules.Phase.Empty }
}
