package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.herd.words

/** `UpNextTests.swift`. */
class UpNextRulesTest {
    private fun phase(snapshot: UpNextCachedSnapshot?, failed: Boolean = false, loaded: Boolean = true, hasRows: Boolean = false) =
        UpNextRules.phase(snapshot, loaded, failed, hasRows)

    @Test
    fun `waiting, loading and failure never look like an empty list or hide known work`() {
        assertEquals(UpNextRules.Phase.Loading, phase(null, loaded = false))
        assertEquals(UpNextRules.Phase.Waiting, phase(null))
        assertEquals(UpNextRules.Phase.Failed, phase(null, failed = true))
        assertEquals(UpNextRules.Phase.Empty, phase(snapshot()))
        assertEquals(UpNextRules.Phase.Failed, phase(snapshot(failed = 2)))
        val partly = snapshot(section(listOf(issue(1))), failed = 1)
        assertEquals(UpNextRules.Phase.Ready, phase(partly, failed = true, hasRows = true))
        // Another repository is picked.
        assertEquals(UpNextRules.Phase.Empty, phase(partly))
    }

    @Test
    fun `recommended keeps the server's order, each section with its own cap`() {
        val priority = (12L downTo 1L).map { issue(it, priority = true) }
        val normal = (27L downTo 20L).map { issue(it) }
        val all = snapshot(section(priority, priority = true), section(normal), section(listOf(issue(90, "/b")), repo = "/b"))
        val groups = UpNextRules.groups(all, UpNextSort.Recommended)
        assertEquals(listOf(priority, normal, listOf(issue(90, "/b"))), groups.map { it.items })
        assertEquals(listOf(10, 5, 5), groups.map { it.cap })
        assertEquals(listOf(10, 5, 1), groups.map { it.shown(expanded = false).size })
        assertEquals(listOf(12, 8, 1), groups.map { it.shown(expanded = true).size })
        assertEquals(listOf(12L, 8L, 1L), groups.map { it.totalCount })
        assertEquals(groups.size, groups.map { it.id }.toSet().size)
    }

    @Test
    fun `any other sort mixes the repositories and splits by the issue's own priority`() {
        val a = issue(1, title = "Alpha", age = 10)
        val b = issue(2, "/b", title = "Beta", age = 30)
        val c = issue(3, title = "Charlie", age = 20)
        val urgent = issue(4, priority = true)
        val all = snapshot(section(listOf(c, urgent, a)), section(listOf(b), repo = "/b"))
        val expected =
            mapOf(
                UpNextSort.Newest to listOf(b, c, a),
                UpNextSort.Oldest to listOf(a, c, b),
                UpNextSort.TitleAscending to listOf(a, b, c),
                UpNextSort.TitleDescending to listOf(c, b, a),
            )
        for ((sort, order) in expected) {
            val groups = UpNextRules.groups(all, sort)
            assertEquals(listOf(listOf(urgent), order), groups.map { it.items }, "$sort")
            assertEquals(listOf(10, 5), groups.map { it.cap })
        }
    }

    @Test
    fun `equal ones go by repository name, path and number`() {
        val expected = listOf(issue(3, "/z", "A"), issue(1, "/a", "B"), issue(2, "/a", "B"), issue(1, "/b", "B"))
        for (sort in UpNextSort.entries - UpNextSort.Recommended)
            assertEquals(expected, UpNextRules.groups(snapshot(section(expected.reversed())), sort).single().items, "$sort")
    }

    @Test
    fun `a picked repository counts the priority section anew`() {
        val b = issue(2, "/b", priority = true)
        val all =
            snapshot(
                section(listOf(issue(1, priority = true), b), priority = true),
                section(listOf(issue(3))),
                section(listOf(issue(4, "/b")), repo = "/b"),
            )
        val groups = UpNextRules.groups(all, UpNextSort.Recommended, setOf("/b"))
        assertEquals(listOf(listOf(b), listOf(issue(4, "/b"))), groups.map { it.items })
        assertEquals(1, groups.first().totalCount)
        assertTrue(UpNextRules.groups(all, UpNextSort.Newest, setOf("/missing")).isEmpty())
    }

    @Test
    fun `labels drop only what the row shows anyway`() {
        val labels = listOf("shepherd:priority", "priority", "shepherd:priority-high", "epic", "bug")
        assertEquals(
            listOf("priority", "shepherd:priority-high", "bug"),
            UpNextRules.labels(issue(1, kind = UpNextKind.epic, labels = labels)),
        )
        assertEquals(listOf("priority", "shepherd:priority-high", "epic", "bug"), UpNextRules.labels(issue(1, labels = labels)))
        val other = listOf("Shepherd:Priority", "Epic")
        assertEquals(other, UpNextRules.labels(issue(1, kind = UpNextKind.epic, labels = other)))
    }

    @Test
    fun `repositories left out are named and are no failure`() {
        assertNull(UpNextRules.coldSkipped(listOf(null)))
        assertNull(UpNextRules.coldSkipped(listOf(snapshot())))
        assertEquals(words(R.string.upnext_cold_skipped_one), UpNextRules.coldSkipped(listOf(snapshot().copy(coldSkippedCount = 1), null)))
        val three = listOf(snapshot().copy(coldSkippedCount = 1), snapshot().copy(coldSkippedCount = 2))
        assertEquals(words(R.string.upnext_cold_skipped, 3L), UpNextRules.coldSkipped(three))
        assertEquals(UpNextRules.Phase.Empty, phase(three.first()))
    }

    @Test
    fun `an unknown stored sort is the newest first`() {
        for (sort in UpNextSort.entries) assertEquals(sort, UpNextSort.of(sort.stored))
        assertEquals(UpNextSort.Newest, UpNextSort.of(null))
        assertEquals(UpNextSort.Newest, UpNextSort.of("by mood"))
    }
}
