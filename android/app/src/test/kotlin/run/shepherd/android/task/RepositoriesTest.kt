package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.herd.session

class RepositoriesTest {
    private fun started(repo: String, at: Long) = session(repo = "/repos/$repo").copy(createdAt = at)

    @Test
    fun `the repo a task was last started in comes first`() {
        val repos = listOf(repo("alpha", 10), repo("beta", 30), repo("gamma"))
        assertEquals("beta", Repositories.preselected(repos, emptyList())?.name)
        // Started after the repos were read; unlisted repos don't count.
        val sessions = listOf(started("gamma", 40), started("alpha", 20), started("hidden", 99))
        assertEquals("gamma", Repositories.preselected(repos, sessions)?.name)
        assertEquals(listOf("gamma", "beta", "alpha"), Repositories.recent(repos, sessions).map { it.name })
        assertEquals(20L, Repositories.lastUsed(repos, sessions)["/repos/alpha"])
    }

    @Test
    fun `without a task start the first repo is taken`() {
        assertEquals("zeta", Repositories.preselected(listOf(repo("zeta"), repo("alpha")), emptyList())?.name)
        assertNull(Repositories.preselected(emptyList(), emptyList()))
        assertEquals(listOf("Alpha", "beta"), Repositories.alphabetical(listOf(repo("beta"), repo("Alpha"))).map { it.name })
        assertEquals(listOf("a", "b"), Repositories.recent(listOf(repo("b", 1), repo("a", 1)), emptyList()).map { it.name })
    }

    @Test
    fun `the base is the default branch, the current one, the first or main`() {
        assertEquals("trunk", Repositories.baseBranch(branchListing("a", current = "b", default = "trunk")))
        assertEquals("b", Repositories.baseBranch(branchListing("a", current = "b", default = null)))
        assertEquals("a", Repositories.baseBranch(branchListing("a", default = null)))
        assertEquals("main", Repositories.baseBranch(branchListing()))
        assertEquals("main", Repositories.baseBranch(null))
    }

    @Test
    fun `a missing base needs an answer that says so`() {
        fun status(upstream: Boolean = false, local: Boolean = false) = BranchStatus(0, 0, false, upstream, local)
        assertTrue(Repositories.baseMissing(branchListing(), status()))
        assertFalse(Repositories.baseMissing(branchListing("main"), status()))
        assertFalse(Repositories.baseMissing(branchListing(), status(upstream = true)))
        assertFalse(Repositories.baseMissing(branchListing(), status(local = true)))
        assertFalse(Repositories.baseMissing(branchListing(), null))
        assertFalse(Repositories.baseMissing(null, status()))
    }
}
