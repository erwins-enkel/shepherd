package run.shepherd.android.steers

import kotlin.test.Test
import kotlin.test.assertEquals
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.ProtectedPathProposalPrsInner
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.queues.issue

fun steer(
    id: String,
    bar: Boolean = true,
    repos: List<String>? = null,
    providers: List<AgentProvider>? = null,
) = ComposeSteer(id, id, "do $id", inSteerBar = bar, onIssues = !bar, repos = repos, agentProviders = providers)

fun List<ComposeSteer>.ids() = map { it.id }

/** The cases of `SteerScopeTests.swift`; those about the library are in [ServerSteersTest]. */
class SteerScopeTest {
    @Test
    fun `the scope is the web's rule`() {
        val steers =
            listOf(
                steer("universal"),
                steer("issues-only", bar = false),
                steer("shepherd-only", repos = listOf("shepherd")),
                steer("other-repo", repos = listOf("other")),
                steer("codex-only", providers = listOf(AgentProvider.codex)),
                steer("empty-lists", repos = emptyList(), providers = emptyList()),
            )
        fun ids(repo: String?, provider: AgentProvider?) = SteerScope.barSteers(steers, repo, provider).ids()
        assertEquals(listOf("universal", "shepherd-only", "empty-lists"), ids("shepherd", AgentProvider.claude))
        assertEquals(listOf("universal", "shepherd-only", "codex-only", "empty-lists"), ids("shepherd", AgentProvider.codex))
        // An unknown name hides a repo's own steers.
        assertEquals(listOf("universal", "empty-lists"), ids(null, AgentProvider.claude))
        assertEquals(listOf("universal", "other-repo", "codex-only", "empty-lists"), ids("other", null))
    }

    @Test
    fun `an issue offers what applies to its repository`() {
        val steers =
            listOf(
                steer("bar-only"),
                steer("any", bar = false),
                steer("shepherd-only", bar = false, repos = listOf("shepherd")),
                steer("other-repo", bar = false, repos = listOf("other")),
                steer("codex-only", bar = false, providers = listOf(AgentProvider.codex)),
            )
        val repos = listOf(Repo(name = "shepherd", path = "/a", realPath = "/a", display = "~/a", isFork = false, hidden = false))
        fun ids(item: UpNextItem) = SteerScope.issueSteers(steers, item, repos).ids()
        assertEquals(listOf("any", "shepherd-only", "codex-only"), ids(issue(1)))
        assertEquals(listOf("any", "codex-only"), ids(issue(1, "/unknown")))
        val epic = issue(1, kind = UpNextKind.epic)
        assertEquals(emptyList(), ids(epic), "its run starts what is in it")
        assertEquals(listOf("any", "shepherd-only", "codex-only"), ids(epic.copy(epicParent = ProtectedPathProposalPrsInner(9, "Epic"))))
    }

    @Test
    fun `a title is emoji and label`() {
        assertEquals("a", steer("a").title)
        assertEquals("a", steer("a").copy(emoji = "").title)
        assertEquals("🚀 a", steer("a").copy(emoji = "🚀").title)
    }

    /** From `SteerShortcutTests.swift`. */
    @Test
    fun `icons only keeps the label of a steer without an emoji`() {
        val steer = steer("commit")
        assertEquals("commit", steer.title(iconsOnly = true))
        assertEquals("commit", steer.copy(emoji = "").title(iconsOnly = true))
        assertEquals("💯", steer.copy(emoji = "💯").title(iconsOnly = true))
        assertEquals("💯 commit", steer.copy(emoji = "💯").title(iconsOnly = false))
    }
}
