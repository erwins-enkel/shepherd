package run.shepherd.android.epics

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChildArchivedReview
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.ui.HerdContent
import run.shepherd.android.ui.HerdControls
import run.shepherd.android.ui.HerdLayout
import run.shepherd.android.ui.HerdSection
import run.shepherd.android.ui.ServerEpic
import run.shepherd.android.ui.herdUiState

/** The one-server cases of `IOSEpicGroupingTests.swift`, on the whole list. */
class EpicGroupsTest {
    private fun member(id: String, issue: Long, parent: Long? = 193, repo: String = calendar.repo, status: SessionStatus = SessionStatus.running) =
        session(id, status, repo).copy(epicParent = parent, issueNumber = issue)

    private fun entries(vararg epics: Epic) = epics.associate { it.key to EpicEntry(it, read = 1) }

    private val server = UUID(0, 1)

    private fun source(herd: HerdData, epics: Map<EpicKey, EpicEntry>, server: UUID = this.server) =
        HerdSource(server, "$server", "i$server", FeedState(herd, loaded = true, live = true), epics)

    private fun sections(
        herd: HerdData,
        epics: Map<EpicKey, EpicEntry> = entries(epic193()),
        controls: HerdControls = HerdControls(),
    ): List<HerdSection> {
        val content = herdUiState(listOf(source(herd, epics)), controls, NOW).content
        return if (content is HerdContent.Empty) emptyList() else assertIs<HerdContent.Sections>(content).sections
    }

    private fun List<HerdSection>.epics() = filterIsInstance<HerdSection.Epic>()

    private fun HerdSection.ids() = rows.map { it.card.id }

    private val other = session("other", SessionStatus.running, calendar.repo)

    @Test
    fun `a child's session is shown once, under its epic`() {
        val all = sections(HerdData(listOf(member("s-189", 189), other)))
        // What works on its own comes before the epics.
        assertEquals(listOf(listOf("other"), listOf("s-189")), all.map { it.ids() })
        val group = all.epics().single()
        assertEquals(calendar, group.group.key)
        assertEquals(189, group.rows.single().chain?.number)
        assertNull(all.first().rows.single().chain)
    }

    @Test
    fun `a session groups before its epic was read`() {
        val group = sections(HerdData(listOf(member("s-189", 189))), emptyMap()).epics().single()
        assertEquals(listOf("s-189"), group.ids())
        assertNull(group.group.digest)
        assertNull(group.group.fold)
    }

    @Test
    fun `the parent's own session and those without an epic stay where they were`() {
        val herd = HerdData(listOf(member("parent", 193), member("none", 7, parent = null)))
        assertEquals(listOf(listOf("parent", "none")), sections(herd).map { it.ids() })
    }

    @Test
    fun `a session whose pull request the epic has is done with it`() {
        val merged = epic193().let { e -> e.copy(children = e.children.map { if (it.number == 187L) it.copy(integratedPrNumber = 77) else it }) }
        fun groups(number: Long, state: PrState) =
            sections(HerdData(listOf(member("s-187", 187)), git = mapOf("s-187" to git(state).copy(number = number))), entries(merged)).epics()
        assertEquals(emptyList(), groups(77, PrState.merged))
        assertEquals(1, groups(78, PrState.merged).size, "a later pull request is new work")
        assertEquals(1, groups(77, PrState.`open`).size)
    }

    @Test
    fun `groups are sorted by repository and then by epic`() {
        val herd =
            HerdData(
                listOf(
                    member("a", 1, parent = 20, repo = "/x/repo10"),
                    member("b", 1, parent = 30, repo = "/x/repo9"),
                    member("c", 1, parent = 5, repo = "/x/repo9"),
                )
            )
        assertEquals(listOf(5L, 30L, 20L), sections(herd, emptyMap()).epics().map { it.group.key.parent })
    }

    @Test
    fun `the repository filter and the views apply to epics too`() {
        val herd = HerdData(listOf(member("s-189", 189), session("b", SessionStatus.running, "/repos/b")))
        assertEquals(emptyList(), sections(herd, controls = HerdControls(repo = "b")).epics())
        assertEquals(emptyList(), sections(herd, controls = HerdControls(lens = HerdLens.Ready)).epics(), "it is still running")
    }

    @Test
    fun `an epic that leads without a session shows only under All and only while it runs`() {
        val herd = HerdData(listOf(other), drain = mapOf(calendar.repo to drain()))
        assertEquals(listOf(true), sections(herd).epics().map { it.group.sessionless })
        assertEquals(1, sections(herd.copy(sessions = emptyList())).size, "then the list isn't empty")
        assertEquals(1, sections(herd, entries(epic193(EpicRunStatus.paused))).epics().size)
        for (epics in listOf(emptyMap(), entries(epic193(EpicRunStatus.idle)), mapOf(calendar to EpicEntry())))
            assertEquals(emptyList(), sections(herd, epics).epics())
        val done = epic193().let { e -> e.copy(children = e.children.map { it.copy(state = EpicChildState.merged) }) }
        assertEquals(emptyList(), sections(herd, entries(done)).epics())
        assertEquals(emptyList(), sections(herd, controls = HerdControls(lens = HerdLens.Ready)).epics())
        val worked = herd.copy(sessions = listOf(member("s-189", 189)))
        assertEquals(listOf(false), sections(worked).epics().map { it.group.sessionless }, "never twice")
        assertEquals(emptyList(), sections(worked, controls = HerdControls(lens = HerdLens.Ready)).epics())
    }

    @Test
    fun `a shelved child leaves its epic, which still isn't one nobody works on`() {
        val shelved = member("s-189", 189, status = SessionStatus.blocked).copy(shelved = true)
        val herd = HerdData(listOf(shelved), drain = mapOf(calendar.repo to drain()))
        assertEquals(listOf(listOf("s-189")), sections(herd).map { it.ids() })
        assertEquals(emptyList(), sections(herd).epics())
        val both = sections(herd.copy(sessions = listOf(shelved, member("s-187", 187)))).epics().single()
        assertEquals(listOf("s-187"), both.ids())
        assertEquals(0, both.group.cues.blocked)
    }

    @Test
    fun `those without a session come last`() {
        val herd = HerdData(listOf(member("z", 1, parent = 9, repo = "/repos/zz")), drain = mapOf(calendar.repo to drain()))
        assertEquals(listOf(9L, 193L), sections(herd).epics().map { it.group.key.parent })
    }

    @Test
    fun `a repository's heading still counts the sessions of its epics`() {
        val byRepo = HerdControls(HerdLayout(byRepo = true))
        val repo = assertIs<HerdSection.Repo>(sections(HerdData(listOf(member("s-189", 189), other)), controls = byRepo).last())
        assertEquals(listOf("other"), repo.ids())
        assertEquals(2, repo.counts.values.sum())
        assertEquals(1, repo.above)
        val alone = assertIs<HerdSection.Repo>(sections(HerdData(listOf(member("s-189", 189))), controls = byRepo).last())
        assertEquals(1 to emptyList<String>(), alone.above to alone.ids(), "one without rows of its own says where they are")
    }

    @Test
    fun `what needs the operator is counted on the heading`() {
        val stages = mapOf("a" to HerdStage.CiFailed, "b" to HerdStage.NeedsRework, "c" to HerdStage.BranchProtectionBlocked, "d" to HerdStage.Ready, "e" to HerdStage.Ready)
        val sessions = stages.keys.mapIndexed { i, id -> member(id, 300L + i, status = SessionStatus.idle) } + member("f", 400, status = SessionStatus.blocked) + member("g", 401, status = SessionStatus.blocked)
        fun cues(herd: HerdData) =
            EpicGroups.of(sessions, herd, emptyMap(), true, emptySet()) { s: Session -> stages[s.id] ?: HerdStage.Active }.single().cues
        assertEquals(EpicCues(1, 1, 1, 2, 2), cues(HerdData(sessions)))
        assertEquals(1, cues(HerdData(sessions, workingBlocked = mapOf("g" to true))).blocked, "as it is shown")
    }

    @Test
    fun `open pull requests without a session have a row and aren't folded`() {
        val reviewed =
            epic193().let { e ->
                e.copy(children = e.children.map { if (it.number == 191L) it.copy(archivedReview = EpicChildArchivedReview(211, "https://f/p")) else it })
            }
        val herd = HerdData(listOf(member("s-189", 189)))
        val group = sections(herd, entries(reviewed)).epics().single().group
        assertEquals(listOf(191L), group.reviews.map { it.issue })
        assertEquals(setOf(188L, 190L, 192L), group.fold?.stages.orEmpty().flatMap { it.items }.map { it.child.number }.toSet())
    }

    @Test
    fun `a hold and a halt belong to the repository's leading epic`() {
        fun group(status: DrainStatus) =
            sections(HerdData(listOf(member("s-189", 189)), drain = mapOf(status.repoPath to status))).epics().first { it.group.key == calendar }.group
        assertEquals("usage", group(drain("usage")).hold?.code)
        assertEquals(EpicHalt("sandbox_interactive", "standard"), group(drain("sandbox_interactive", "standard")).halt)
        assertNull(group(drain("usage", parent = 194)).hold)
        assertNull(group(drain("sandbox_interactive", repo = "/repos/b")).halt)
    }

    @Test
    fun `merged sessions of an epic aren't cleared with the others`() {
        val merged = git(PrState.merged, checks = ChecksState.success)
        val herd = HerdData(listOf(member("s-189", 189), session("m", repo = calendar.repo)), git = mapOf("s-189" to merged, "m" to merged))
        val state = herdUiState(listOf(source(herd, entries(epic193()))), HerdControls(), NOW)
        assertEquals(listOf(SessionKey(server, "m")), state.merged)
        val stage = assertIs<HerdContent.Sections>(state.content).sections.last()
        assertEquals(words(R.string.herd_merged_group, 1), assertIs<HerdSection.Stage>(stage).heading)
    }

    @Test
    fun `folding is remembered per epic`() {
        val herd = HerdData(listOf(member("s-189", 189), member("x", 1, parent = 200)))
        val all = sections(herd, controls = HerdControls(collapsedEpics = setOf(ServerEpic(server, calendar)), unfoldedEpics = setOf(ServerEpic(server, calendar)))).epics()
        assertEquals(listOf(true to true, false to false), all.map { it.collapsed to it.unfolded })
        assertTrue(all.first().rows.isNotEmpty(), "the heading still knows them")
    }

    @Test
    fun `two servers with the same epic keep a group each`() {
        val herd = HerdData(listOf(member("s-189", 189)))
        val other = UUID(0, 2)
        val controls = HerdControls(collapsedEpics = setOf(ServerEpic(other, calendar)))
        val state = herdUiState(listOf(source(herd, entries(epic193())), source(herd, emptyMap(), other)), controls, NOW)
        val groups = assertIs<HerdContent.Sections>(state.content).sections.epics()
        assertEquals(listOf(server to false, other to true), groups.map { it.server to it.collapsed })
        assertEquals(listOf(SessionKey(server, "s-189"), SessionKey(other, "s-189")), groups.flatMap { g -> g.rows.map { it.key } })
    }
}
