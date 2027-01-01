package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.herd.session

/** The queue cases of `IOSMergedServerPresentationTests.swift`. */
class MergedQueuesTest {
    private val studio = Offer("studio", snapshot(section(listOf(issue(1, age = 10), issue(2, age = 30)))))
    private val laptop =
        Offer("laptop", snapshot(section(listOf(issue(1, age = 20))), section(listOf(issue(3, "/b", age = 40)), repo = "/b")))

    private fun ages(sort: UpNextSort) = MergedQueues.issues(listOf(studio, laptop), sort).flatMap { it.items }.map { it.value.createdAt }

    @Test
    fun `issues of all servers are sorted together, equal numbers stay two`() {
        assertEquals(listOf(40L, 30L, 20L, 10L), ages(UpNextSort.Newest))
        assertEquals(listOf(10L, 20L, 30L, 40L), ages(UpNextSort.Oldest))
        val rows = MergedQueues.issues(listOf(studio, laptop), UpNextSort.Newest).flatMap { it.items }
        assertEquals(4, rows.map { it.source to UpNextRules.key(it.value) }.toSet().size)
    }

    @Test
    fun `recommended puts the same repository of two servers into one group`() {
        val groups = MergedQueues.issues(listOf(studio, laptop), UpNextSort.Recommended)
        assertEquals(listOf("repo:/a", "repo:/b"), groups.map { it.id })
        assertEquals(listOf(3L, 1L), groups.map { it.totalCount })
    }

    @Test
    fun `recommended ranks across servers before the cap`() {
        val a = Offer("a", snapshot(section((1L..5L).map { issue(it, age = it) })))
        val b =
            Offer(
                "b",
                snapshot(
                    section(
                        listOf(
                            issue(9, age = 100, kind = UpNextKind.bug),
                            issue(8, age = 200, kind = UpNextKind.epic),
                            issue(7, age = 50, kind = UpNextKind.bug),
                        )
                    )
                ),
            )
        for (order in listOf(listOf(a, b), listOf(b, a))) {
            val group = MergedQueues.issues(order, UpNextSort.Recommended).single()
            assertEquals(listOf(8L, 7L, 9L, 1L, 2L), group.shown(expanded = false).map { it.value.number })
            assertEquals(8L, group.totalCount)
        }
    }

    @Test
    fun `priority issues lead and follow the order of the repositories`() {
        val a =
            Offer(
                "a",
                snapshot(
                    section(listOf(issue(5, "/b", age = 1, priority = true)), priority = true),
                    section(listOf(issue(1))),
                    section(listOf(issue(2, "/b")), repo = "/b"),
                ),
            )
        val b = Offer("b", snapshot(section(listOf(issue(6, age = 9, priority = true)), priority = true)))
        val groups = MergedQueues.issues(listOf(b, a), UpNextSort.Recommended)
        assertEquals(listOf("priority", "repo:/a", "repo:/b"), groups.map { it.id })
        assertEquals(listOf(6L, 5L), groups.first().items.map { it.value.number })
        assertEquals("priority", MergedQueues.issues(listOf(studio, a), UpNextSort.Recommended).first().id)
    }

    @Test
    fun `one server alone keeps its own order`() {
        val own = listOf(issue(3, age = 9), issue(1, age = 1), issue(2, age = 5, kind = UpNextKind.epic))
        assertEquals(own, MergedQueues.issues(listOf(Offer("a", snapshot(section(own)))), UpNextSort.Recommended).single().items.map { it.value })
    }

    @Test
    fun `each server is filtered by its own paths`() {
        val rows = MergedQueues.issues(listOf(Offer("studio", studio.snapshot, setOf("/a")), Offer("laptop", laptop.snapshot, setOf("/b"))), UpNextSort.Oldest)
        assertEquals(listOf("studio" to 1L, "studio" to 2L, "laptop" to 3L), rows.flatMap { it.items }.map { it.source to it.value.number })
    }

    @Test
    fun `a selected issue shows when its group is folded`() {
        val group = MergedQueues.issues(listOf(Offer("a", snapshot(section((1L..9L).map { issue(it, age = it) })))), UpNextSort.Oldest).single()
        assertEquals(listOf(1L, 2L, 3L, 4L, 5L, 8L), group.shown(expanded = false) { it.value.number == 8L }.map { it.value.number })
        assertEquals(9, group.shown(expanded = true).size)
    }

    @Test
    fun `pull requests share the bands`() {
        val a = Offer("a", snapshot(prs = listOf(pr(1, UpNextPrBand.blocked, age = 1), pr(2, age = 5))))
        val b = Offer("b", snapshot(prs = listOf(pr(2, age = 9), pr(3, UpNextPrBand.review))))
        val bands = MergedQueues.pullRequests(listOf(a, b), UpNextSort.Newest)
        assertEquals(listOf(UpNextPrBand.ready, UpNextPrBand.review, UpNextPrBand.blocked), bands.map { it.band })
        assertEquals(listOf("b", "a"), bands.first().prs.map { it.source })
        assertEquals(listOf("a", "b"), MergedQueues.pullRequests(listOf(a, b), UpNextSort.Recommended).first().prs.map { it.source })
    }

    @Test
    fun `finished sessions and owed steps go by time`() {
        fun done(id: String, at: Long) = session(id).copy(archivedAt = at)
        val finished = MergedQueues.finished(listOf(From("a", done("same", 10)), From("b", done("same", 10)), From("b", done("new", 20))))
        assertEquals(listOf("b" to "new", "a" to "same", "b" to "same"), finished.map { it.source to it.value.id })
        fun record(id: String, at: Long) = PostMergeSteps(id, "TASK-$id", "/a", 1, "title", emptyList(), null, null, at, at, null)
        val owed = MergedQueues.owed(listOf(From("a", record("x", 1)), From("b", record("y", 2)), From("b", record("x", 1))))
        assertEquals(listOf("b" to "y", "a" to "x", "b" to "x"), owed.map { it.source to it.value.sessionId })
    }

    @Test
    fun `a server that owes an answer is named`() {
        val phases =
            listOf(
                From("a", UpNextRules.Phase.Ready),
                From("b", UpNextRules.Phase.Loading),
                From("c", UpNextRules.Phase.Failed),
                From("d", UpNextRules.Phase.Empty),
                From("e", UpNextRules.Phase.Waiting),
            )
        assertEquals(listOf("b", "c", "e"), MergedQueues.missing(phases).map { it.source })
        assertTrue(MergedQueues.missing(listOf(From("d", UpNextRules.Phase.Empty))).isEmpty())
    }
}
