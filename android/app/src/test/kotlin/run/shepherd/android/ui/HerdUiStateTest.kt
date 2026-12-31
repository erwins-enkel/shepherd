package run.shepherd.android.ui

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblem

/** The list as a whole, with the grouping cases of `IOSSessionListPresentationTests.swift`. */
class HerdUiStateTest {
    private val herd =
        HerdData(
            sessions =
                listOf(
                    session("01"),
                    session("80", SessionStatus.running),
                    session("72", repo = "/repos/b"),
                    session("99", SessionStatus.blocked),
                ),
            git =
                mapOf(
                    "01" to git(PrState.merged),
                    "72" to git(checks = ChecksState.pending),
                ),
        )
    private val live = FeedState(herd, loaded = true, live = true)

    private fun ui(feed: FeedState = live, controls: HerdControls = HerdControls()) = herdUiState(feed, controls, NOW)

    private fun sections(state: HerdUiState) = assertIs<HerdContent.Sections>(state.content).sections

    private fun HerdSection.ids() = rows.map { it.card.id }

    private fun empty(state: HerdUiState) = assertIs<HerdContent.Empty>(state.content).why

    @Test
    fun `groups are in stage order and keep the server's order`() {
        val stages = sections(ui()).map { assertIs<HerdSection.Stage>(it) }
        assertEquals(listOf(HerdStage.Active, HerdStage.CiRunning, HerdStage.Merged), stages.map { it.stage })
        assertEquals(listOf(listOf("80", "99"), listOf("72"), listOf("01")), stages.map { it.ids() })
        assertNull(stages.first().heading)
        assertEquals(words(R.string.herd_merged_group, 1), stages.last().heading)
    }

    @Test
    fun `ready leaves what waits for the operator`() {
        val more =
            herd.copy(
                sessions = herd.sessions + session("foreign") + session("failed") + session("review"),
                git =
                    herd.git +
                        mapOf(
                            "foreign" to git().copy(handoff = PrHandoff.reviewer),
                            "failed" to git(checks = ChecksState.failure),
                        ),
                criticRunning = setOf("review"),
                workingBlocked = mapOf("99" to true),
            )
        val shown = sections(ui(live.copy(herd = more), HerdControls(lens = HerdLens.Ready)))
        assertEquals(listOf("failed", "01"), shown.flatMap { it.ids() })
    }

    @Test
    fun `a repository filters until its last session ends`() {
        val picked = ui(controls = HerdControls(repo = "b"))
        assertEquals(listOf("72"), sections(picked).flatMap { it.ids() })
        assertEquals(listOf("a" to 3, "b" to 1), picked.repos.map { it.name to it.count })
        val gone = ui(live.copy(herd = herd.copy(sessions = herd.sessions.filter { it.id != "72" })), picked.controls)
        assertNull(gone.controls.repo)
        assertEquals(3, sections(gone).sumOf { it.rows.size })
    }

    @Test
    fun `by repository the rows carry their stage and the headings count`() {
        val layout = HerdLayout(byRepo = true, collapsedRepos = setOf("b"))
        val repos = sections(ui(controls = HerdControls(layout))).map { assertIs<HerdSection.Repo>(it) }
        assertEquals(listOf("a" to false, "b" to true), repos.map { it.name to it.collapsed })
        assertEquals(listOf("80", "99", "01"), repos.first().ids())
        assertEquals(mapOf(HerdStatus.Running to 1, HerdStatus.Blocked to 1, HerdStatus.Idle to 1), repos.first().counts)
    }

    @Test
    fun `only groups with a heading collapse`() {
        val controls = HerdControls(collapsedStages = setOf(HerdStage.Active, HerdStage.Merged))
        assertEquals(listOf(false, false, true), sections(ui(controls = controls)).map { it.collapsed })
    }

    @Test
    fun `the CLI shows once two providers are in the list`() {
        val codex = herd.sessions.last().copy(agentProvider = AgentProvider.codex)
        val mixed = live.copy(herd = herd.copy(sessions = herd.sessions.dropLast(1) + codex))
        fun badges(state: HerdUiState) = sections(state).flatMap { it.rows }.map { row -> row.card.badges.map { it.id } }
        assertTrue(badges(ui(mixed)).all { it.first() == "cli" })
        assertTrue(badges(ui(mixed, HerdControls(repo = "b"))).none { "cli" in it })
    }

    @Test
    fun `an empty list says why`() {
        val nothing = live.copy(herd = HerdData())
        assertEquals(words(R.string.native_sidebar_empty), empty(ui(nothing)))
        assertEquals(words(R.string.herd_ready_empty), empty(ui(nothing, HerdControls(lens = HerdLens.Ready))))
        val busy = live.copy(herd = HerdData(listOf(session("s", SessionStatus.running))))
        val filtered = HerdControls(lens = HerdLens.Ready, repo = "a")
        assertEquals(words(R.string.herd_repo_filter_empty, "a"), empty(ui(busy, filtered)))
    }

    @Test
    fun `not loaded is never an empty list`() {
        assertEquals(HerdContent.Loading, ui(FeedState()).content)
        val failed = ui(FeedState(problem = ServerProblem.Unreachable))
        assertEquals(HerdContent.Failed(ServerProblem.Unreachable), failed.content)
        assertEquals(Freshness.Offline(null), failed.freshness)
    }

    @Test
    fun `old data stays and is marked`() {
        val stale = live.copy(live = false, lastContact = 5)
        assertEquals(Freshness.Connecting, ui(stale).freshness)
        val offline = ui(stale.copy(problem = ServerProblem.Unreachable, incomplete = true))
        assertEquals(Freshness.Offline(5), offline.freshness)
        assertTrue(offline.incomplete)
        assertEquals(4, sections(offline).sumOf { it.rows.size })
        assertEquals(Freshness.Live, ui().freshness)
    }

    @Test
    fun `the merged ones shown can be ended together, in either layout`() {
        assertEquals(listOf("01"), ui().merged)
        assertEquals(listOf("01"), ui(controls = HerdControls(HerdLayout(byRepo = true))).merged)
        assertEquals(emptyList(), ui(controls = HerdControls(repo = "b")).merged)
    }

    @Test
    fun `a card has the actions of its session, and none while the list isn't live`() {
        fun actions(state: HerdUiState) = sections(state).flatMap { it.rows }.associate { it.card.id to it.actions }
        val offered = actions(ui())
        assertEquals(listOf(SessionAction.Stop, SessionAction.End), offered["80"])
        assertEquals(listOf(SessionAction.Resume, SessionAction.Ready, SessionAction.End), offered["72"])
        assertTrue(actions(ui(live.copy(live = false))).values.all { it.isEmpty() })
    }
}
