package run.shepherd.android.task

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.Repo
import run.shepherd.android.herd.session

/** `testComposerRepoListMergesServersAndRoutesToTheServerCarryingIt` of `IOSServerHubTests.swift`, and what differs here. */
class RepoChoicesTest {
    private val a = UUID(0, 1)
    private val b = UUID(0, 2)
    private val c = UUID(0, 3)

    private fun repo(name: String, path: String, slug: String? = null, host: String? = "github.com", used: Long? = null) =
        Repo(name, path, "~$path", path, isFork = false, hidden = false, lastUsedAt = used, remoteSlug = slug, remoteHost = host.takeIf { slug != null })

    private fun source(server: UUID, vararg repos: Repo, live: Boolean = true, instance: String? = null) =
        RepoSource(server, "server ${server.leastSignificantBits}", live, instance, repos.toList(), emptyList())

    private val studio = source(a, repo("shepherd", "/studio/shepherd", "kai/shepherd"), repo("site", "/studio/site"))
    private val laptop = source(b, repo("Shepherd", "/laptop/shepherd", "Kai/Shepherd"), repo("notes", "/laptop/notes"), instance = "laptop")
    private val both = listOf(studio, laptop)

    private fun List<RepoChoice>.named(name: String) = single { it.name == name }

    @Test
    fun `a repository on several servers is one choice`() {
        val choices = RepoChoices.of(both)
        assertEquals(listOf("notes", "shepherd", "site"), choices.map { it.name })
        assertEquals(mapOf(a to "/studio/shepherd", b to "/laptop/shepherd"), choices.named("shepherd").paths)
        assertTrue(choices.named("shepherd").shared)
        assertFalse(choices.named("site").shared)
    }

    @Test
    fun `a draft without a repository has no choice`() {
        val choices = RepoChoices.of(both)
        assertNull(RepoChoices.at(choices, a, null), "not one that only the laptop has")
        assertNull(RepoChoices.at(choices, a, "/studio/gone"))
        assertNull(RepoChoices.at(choices, a, "/laptop/notes"), "a path of another server")
        assertEquals("site", RepoChoices.at(choices, a, "/studio/site")?.name)
    }

    @Test
    fun `a pick stays on the current server if that one has it`() {
        val choices = RepoChoices.of(both)
        assertEquals(b, RepoChoices.route(choices.named("notes"), a, both), "only the laptop has it")
        assertEquals(b, RepoChoices.route(choices.named("shepherd"), b, both))
        assertEquals(a, RepoChoices.route(choices.named("shepherd"), a, both))
    }

    @Test
    fun `a pick goes to a server that answers, else to the first that has it`() {
        fun route(vararg live: Boolean): UUID? {
            val sources = listOf(source(a)) + listOf(b, c).mapIndexed { i, id -> source(id, repo("notes", "/notes"), live = live[i]) }
            return RepoChoices.route(RepoChoices.of(sources).single(), a, sources)
        }
        assertEquals(c, route(false, true))
        assertEquals(b, route(true, true))
        assertEquals(b, route(false, false))
    }

    @Test
    fun `without a remote the name decides`() {
        val sources = listOf(source(a, repo("Site", "/1")), source(b, repo("site", "/2")))
        assertEquals(mapOf(a to "/1", b to "/2"), RepoChoices.of(sources).single().paths)
    }

    @Test
    fun `the same slug on another host is another repository`() {
        val sources = listOf(source(a, repo("app", "/1", "acme/app")), source(b, repo("app", "/2", "acme/app", host = "git.acme.com")))
        assertEquals(setOf(mapOf(a to "/1"), mapOf(b to "/2")), RepoChoices.of(sources).map { it.paths }.toSet())
    }

    @Test
    fun `every checkout of a project on one server can be chosen`() {
        val sources = listOf(source(a, repo("app-two", "/2", "acme/app"), repo("app", "/1", "acme/app")), source(b, repo("app", "/3", "acme/app")))
        val choices = RepoChoices.of(sources)
        assertEquals(listOf("app" to mapOf(a to "/1", b to "/3"), "app-two" to mapOf(a to "/2")), choices.map { it.name to it.paths })
        assertEquals(2, choices.map { it.key }.toSet().size)
        val alike = listOf(source(a, repo("App", "/1"), repo("app", "/2"), repo("app 2", "/3")))
        assertEquals(setOf("/1", "/2", "/3"), RepoChoices.of(alike).mapNotNull { it.paths[a] }.toSet())
    }

    @Test
    fun `the newest use on any server counts`() {
        val first = source(a, repo("old", "/old", used = 1), repo("app", "/1", "acme/app", used = 2), repo("never", "/never"))
        val second = source(b, repo("app", "/2", "acme/app"), repo("new", "/new", used = 5))
            .copy(sessions = listOf(session(repo = "/2").copy(createdAt = 9)))
        assertEquals(listOf("app" to 9L, "new" to 5L, "old" to 1L), RepoChoices.recent(RepoChoices.of(listOf(first, second))).map { it.name to it.lastUsed })
        val many = source(a, *Array(8) { repo("r$it", "/$it", used = it.toLong()) })
        assertEquals(Repositories.RECENT, RepoChoices.recent(RepoChoices.of(listOf(many))).size)
    }

    @Test
    fun `a task can move to the other servers that have the repository`() {
        val shepherd = RepoChoices.of(both).named("shepherd")
        fun others(machines: Set<String>, from: UUID = a) = RepoChoices.others(shepherd, from, machines, both).map { it.server }
        assertEquals(listOf(b), others(emptySet()))
        assertEquals(emptyList(), others(setOf("laptop")), "offered as a machine")
        assertEquals(listOf(a), others(setOf("laptop"), from = b), "nobody knows which one it is")
        assertEquals(emptyList(), RepoChoices.others(RepoChoices.of(both).named("site"), a, emptySet(), both))
        assertEquals(emptyList(), RepoChoices.others(null, a, emptySet(), both))
        assertNull(RepoChoices.route(shepherd, c, emptyList()))
    }
}
