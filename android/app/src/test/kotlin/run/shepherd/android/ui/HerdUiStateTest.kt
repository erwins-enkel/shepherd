package run.shepherd.android.ui

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.server.FeedPart
import run.shepherd.android.herd.Need
import run.shepherd.android.api.models.HoldReason
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.R
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.herd.git
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.machines.dispatch
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd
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

    private fun ui(feed: FeedState = live, controls: HerdControls = HerdControls()) = herdUiState(listOf(source(feed)), controls, NOW)

    private val a = UUID(0, 1)
    private val b = UUID(0, 2)

    private fun source(feed: FeedState, server: UUID = a, instance: String? = "i$server") = HerdSource(server, "server $server", instance, feed)

    private fun sections(state: HerdUiState) = assertIs<HerdContent.Sections>(state.content).sections

    /** All that are listed, those that need the operator first. */
    private fun rows(state: HerdUiState) = state.needs?.rows.orEmpty().map { it.row } + sections(state).flatMap { it.rows }

    private fun List<HerdRow>.ids() = map { it.card.id }

    private fun HerdSection.ids() = rows.map { it.card.id }

    private fun empty(state: HerdUiState) = assertIs<HerdContent.Empty>(state.content).why

    @Test
    fun `groups are in stage order and keep the server's order`() {
        val state = ui()
        assertEquals(listOf("99"), state.needs?.rows?.map { it.row.card.id })
        val sections = sections(state)
        val working = assertIs<HerdSection.Working>(sections.first())
        assertEquals(listOf("80"), working.ids())
        assertTrue(working.rows.single().brief)
        val stages = sections.drop(1).map { assertIs<HerdSection.Stage>(it) }
        assertEquals(listOf(HerdStage.CiRunning, HerdStage.Merged), stages.map { it.stage })
        assertEquals(listOf(listOf("72"), listOf("01")), stages.map { it.ids() })
        assertTrue(stages.flatMap { it.rows }.none { it.brief })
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
        assertEquals(3, rows(gone).size)
    }

    @Test
    fun `by repository the rows carry their stage and the headings count`() {
        val layout = HerdLayout(byRepo = true, collapsedRepos = setOf("b"))
        val repos = sections(ui(controls = HerdControls(layout))).map { assertIs<HerdSection.Repo>(it) }
        assertEquals(listOf("a" to false, "b" to true), repos.map { it.name to it.collapsed })
        assertEquals(listOf("80", "01"), repos.first().ids())
        assertEquals(1, repos.first().above)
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
        fun badges(state: HerdUiState) = rows(state).map { row -> row.card.badges.map { it.id } }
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
        assertEquals(Freshness.Offline(null), failed.freshness(a))
    }

    @Test
    fun `old data stays and is marked`() {
        val stale = live.copy(live = false, lastContact = 5)
        assertEquals(Freshness.Connecting, ui(stale).freshness(a))
        val offline = ui(stale.copy(problem = ServerProblem.Unreachable, incomplete = true))
        assertEquals(Freshness.Offline(5), offline.freshness(a))
        assertTrue(offline.servers.single().incomplete)
        assertEquals(4, rows(offline).size)
        assertEquals(Freshness.Live, ui().freshness(a))
    }

    @Test
    fun `the merged ones shown can be ended together, in either layout`() {
        assertEquals(listOf(SessionKey(a, "01")), ui().merged)
        assertEquals(listOf(SessionKey(a, "01")), ui(controls = HerdControls(HerdLayout(byRepo = true))).merged)
        assertEquals(emptyList(), ui(controls = HerdControls(repo = "b")).merged)
    }

    @Test
    fun `a card has the actions of its session, and none while the list isn't live`() {
        fun actions(state: HerdUiState) = rows(state).associate { it.card.id to it.actions }
        val offered = actions(ui())
        assertEquals(listOf(SessionAction.Stop, SessionAction.Shelve, SessionAction.End), offered["80"])
        assertEquals(listOf(SessionAction.Resume, SessionAction.Shelve, SessionAction.Ready, SessionAction.End), offered["72"])
        assertTrue(actions(ui(live.copy(live = false))).values.all { it.isEmpty() })
    }

    private fun shelve(vararg ids: String) =
        live.copy(herd = herd.copy(sessions = herd.sessions.map { if (it.id in ids) it.copy(shelved = true) else it }))

    @Test
    fun `shelved sessions are in one folded group at the bottom, whatever they are at`() {
        val state = ui(shelve("01", "80", "72", "99"))
        val group = assertIs<HerdSection.Stage>(sections(state).single())
        assertEquals(words(R.string.herd_shelved_group, 4), group.heading)
        assertTrue(group.collapsed)
        assertEquals(emptyList(), state.merged, "one that is shelved isn't cleared away")
        val some = sections(ui(shelve("99"))).drop(1).map { assertIs<HerdSection.Stage>(it) }
        assertEquals(listOf(HerdStage.CiRunning, HerdStage.Merged, HerdStage.Shelved), some.map { it.stage })
        assertEquals(listOf(false, false, true), some.map { it.collapsed })
        assertTrue(some.last().rows.single().card.shelved)
    }

    @Test
    fun `a shelved session asks for nothing but still counts while it works`() {
        assertEquals(mapOf(HerdStatus.Running to 1, HerdStatus.Blocked to 1, HerdStatus.Idle to 2), ui().tallies?.counts)
        val state = ui(shelve("01", "80", "72", "99"))
        assertEquals(HerdTallies(4, mapOf(HerdStatus.Running to 1)), state.tallies)
        assertTrue(state.searchable.none { it.needsYou })
        assertIs<HerdContent.Empty>(ui(shelve("99"), HerdControls(status = HerdStatus.Blocked)).content)
        assertTrue(sections(ui(shelve("72", "99"), HerdControls(lens = HerdLens.Ready))).flatMap { it.ids() }.none { it in setOf("72", "99") })
    }

    @Test
    fun `by repository a shelved session is last and says so`() {
        val repo = sections(ui(shelve("80"), HerdControls(HerdLayout(byRepo = true)))).first()
        assertEquals(listOf("01", "80"), repo.ids())
        assertEquals(listOf(null, R.string.herd_stage_name_shelved), repo.rows.map { it.stageTag })
    }

    @Test
    fun `a session shelved on a machine is in the group, without the action`() {
        val host = SessionHost("mac", "MacBook", InstancePlatform.macos)
        val far = session("far", SessionStatus.blocked).copy(host = host, shelved = true)
        val machine = MachineHerd(host, SessionConnection(SessionConnection.State.connected, 1), HerdData(listOf(far)))
        val state = ui(live.copy(machines = mapOf("mac" to machine)))
        val row = sections(state).last().rows.single()
        assertEquals("far", row.card.id)
        assertFalse(SessionAction.Shelve in row.actions)
        assertEquals(null, state.searchable.single { it.key.session == "far" }.shelved)
        assertEquals(1, state.tallies?.counts?.get(HerdStatus.Blocked), "only the one here")
    }

    private val second = live.copy(herd = HerdData(listOf(session("80", SessionStatus.running), session("b1", repo = "/home/x/b"))))

    private fun both(first: FeedState, other: FeedState, controls: HerdControls = HerdControls()) =
        herdUiState(listOf(source(first), source(other, b)), controls, NOW)

    @Test
    fun `two servers share one list, and each row says where it is from`() {
        val state = both(live, second)
        val rows = rows(state)
        assertEquals(6, rows.size)
        assertEquals(6, rows.distinctBy { it.key }.size)
        assertEquals(listOf("server $a", "server $b"), rows.filter { it.card.id == "80" }.map { it.origin.server })
        assertTrue(state.several)
        assertEquals(listOf("a" to 4, "b" to 2), state.repos.map { it.name to it.count })
        // One server alone needs no name.
        assertTrue(rows(ui()).all { it.origin == RowOrigin() })
        val byRepo = sections(both(live, second, HerdControls(HerdLayout(byRepo = true), repo = "b"))).single()
        assertEquals(setOf(SessionKey(a, "72"), SessionKey(b, "b1")), byRepo.rows.map { it.key }.toSet())
    }

    @Test
    fun `a missing server never makes the list look empty or failed`() {
        val nothing = live.copy(herd = HerdData())
        val down = FeedState(problem = ServerProblem.Unreachable)
        val dismissed = HerdControls(dismissed = setOf(b))
        // The other may have sessions.
        for (missing in listOf(down, FeedState())) {
            val state = both(nothing, missing, dismissed)
            assertEquals(HerdContent.Sections(emptyList()), state.content)
            assertTrue(state.servers.none { it.dismissed })
            assertEquals(4, rows(both(live, missing)).size)
        }
        assertEquals(listOf(false, true), both(live, down, dismissed).servers.map { it.dismissed })
        assertIs<HerdContent.Empty>(both(nothing, nothing).content)
        assertIs<HerdContent.Failed>(both(down, down).content)
        assertEquals(HerdContent.Loading, both(down, FeedState()).content)
    }

    @Test
    fun `a server that is away dims its own rows only`() {
        val state = both(live, second.copy(live = false, problem = ServerProblem.Unreachable))
        assertEquals(mapOf(a to true, b to false), sections(state).flatMap { it.rows }.associate { it.key.server to it.origin.live })
        assertTrue(sections(state).flatMap { it.rows }.filter { it.key.server == b }.all { it.actions.isEmpty() })
    }

    @Test
    fun `a mirrored session shows its machine, offers nothing out of reach and stays out of ready and clear merged`() {
        val far = session("far").copy(host = SessionHost("mac", "MacBook", InstancePlatform.macos))
        val machine =
            MachineHerd(
                far.host!!,
                SessionConnection(SessionConnection.State.disconnected, 7),
                HerdData(listOf(far), git = mapOf("far" to git(PrState.merged))),
            )
        val feed = live.copy(machines = mapOf("mac" to machine))
        val row = sections(ui(feed)).flatMap { it.rows }.single { it.card.id == "far" }
        assertEquals(RowOrigin(disconnectedSince = 7, live = false), row.origin)
        assertTrue(row.actions.isEmpty())
        val reached = live.copy(machines = mapOf("mac" to machine.copy(connection = SessionConnection(SessionConnection.State.connected, 8))))
        assertTrue(SessionAction.End in sections(ui(reached)).flatMap { it.rows }.single { it.card.id == "far" }.actions)
        assertTrue(row.card.metadata.contains(Words.Plain("MacBook · TASK-far")))
        assertEquals(listOf(SessionKey(a, "01")), ui(feed).merged)
        assertTrue(sections(ui(feed, HerdControls(lens = HerdLens.Ready))).flatMap { it.rows }.none { it.card.id == "far" })
    }

    private val child = session("child", SessionStatus.done).copy(epicParent = 7, issueNumber = 8, auto = true)
    private val other = session("other").copy(epicParent = 7, issueNumber = 9)
    private val far = session("far").copy(host = SessionHost("mac", "MacBook", InstancePlatform.macos))

    /** Two to merge here and one on a machine, next to those that aren't. */
    private val busy =
        FeedState(
            HerdData(
                listOf(session("idle"), session("green"), session("busy", SessionStatus.running), child, other),
                git = mapOf("green" to git(), "child" to git()),
            ),
            machines =
                mapOf(
                    "mac" to
                        MachineHerd(
                            far.host!!,
                            SessionConnection(SessionConnection.State.connected, 1),
                            HerdData(listOf(far, far.copy(id = "far busy", status = SessionStatus.running)), git = mapOf("far" to git())),
                        )
                ),
            loaded = true,
            live = true,
        )

    private val everything = HerdTallies(7, mapOf(HerdStatus.Running to 2, HerdStatus.Idle to 2, HerdStatus.Merge to 3))

    @Test
    fun `a status filter narrows groups, epics and mirrored rows but not what is counted`() {
        val merge = ui(busy, HerdControls(status = HerdStatus.Merge))
        assertEquals(listOf("green", "child", "far"), merge.needs?.rows?.map { it.row.card.id })
        assertEquals(1, sections(merge).filterIsInstance<HerdSection.Epic>().single().above)
        assertEquals(emptyList(), sections(merge).filterIsInstance<HerdSection.Stage>())
        assertEquals(everything, merge.tallies)
        assertEquals(ui(busy).origins, merge.origins)
        val drained = ui(busy, HerdControls(status = HerdStatus.Merge, origin = SessionOrigin.Drain))
        assertEquals(listOf("child"), rows(drained).ids())
        assertEquals(everything, drained.tallies)
        assertIs<HerdContent.Empty>(ui(busy, HerdControls(status = HerdStatus.Blocked)).content)
    }

    @Test
    fun `the tallies are the same in every view and follow the repository`() {
        for (lens in HerdLens.entries) assertEquals(everything, ui(busy, HerdControls(lens = lens)).tallies, lens.name)
        assertEquals(HerdTallies(1, mapOf(HerdStatus.Idle to 1)), ui(controls = HerdControls(repo = "b")).tallies)
        val ended = busy.copy(herd = busy.herd.copy(sessions = busy.herd.sessions + session("old", SessionStatus.archived)))
        assertEquals(everything, ui(ended).tallies)
        // Nobody has said yet that there are none.
        assertNull(ui(FeedState()).tallies)
        assertEquals(4, both(live, FeedState()).tallies?.total)
        assertEquals(HerdTallies(0, emptyMap()), ui(live.copy(herd = HerdData())).tallies)
    }

    @Test
    fun `an origin filter narrows every server`() {
        val scheduled = session("nightly").copy(scheduleId = "sch-1", auto = true)
        val first = FeedState(HerdData(listOf(scheduled, session("mine"), session("drained").copy(auto = true))), loaded = true, live = true)
        val laptop = FeedState(HerdData(listOf(session("its").copy(auto = true))), loaded = true, live = true)
        val counts = mapOf(SessionOrigin.Scheduled to 1, SessionOrigin.Drain to 2, SessionOrigin.Manual to 1)
        fun ids(origin: SessionOrigin?) =
            both(first, laptop, HerdControls(origin = origin)).also { assertEquals(counts, it.origins) }.let { state ->
                rows(state).ids().toSet()
            }
        assertEquals(setOf("nightly", "mine", "drained", "its"), ids(null))
        assertEquals(setOf("nightly"), ids(SessionOrigin.Scheduled))
        assertEquals(setOf("drained", "its"), ids(SessionOrigin.Drain))
        assertEquals(setOf("mine"), ids(SessionOrigin.Manual))
    }

    @Test
    fun `what a filter left empty names the filter`() {
        val blocked = words(R.string.topbar_blocked_label)
        val status = HerdControls(status = HerdStatus.Blocked)
        assertEquals(words(R.string.herd_status_filter_empty, blocked), empty(ui(busy, status)))
        assertEquals(words(R.string.herd_status_repo_filter_empty, blocked, "a"), empty(ui(busy, status.copy(repo = "a"))))
        val origin = HerdControls(origin = SessionOrigin.Scheduled)
        assertEquals(SessionOrigin.emptyText(SessionOrigin.Scheduled, false), empty(ui(busy, origin)))
        for (narrowed in listOf(origin.copy(repo = "a"), origin.copy(lens = HerdLens.Ready), origin.copy(status = HerdStatus.Blocked)))
            assertEquals(SessionOrigin.emptyText(SessionOrigin.Scheduled, true), empty(ui(busy, narrowed)))
    }

    @Test
    fun `a filter leaves out what no session stands for`() {
        val waits = live.copy(herd = herd.copy(dispatches = listOf(dispatch())))
        assertEquals(setOf(a), ui(waits).waiting.keys)
        for (picked in listOf(HerdControls(status = HerdStatus.Idle), HerdControls(origin = SessionOrigin.Manual)))
            assertEquals(emptyMap(), ui(waits, picked).waiting)
    }

    @Test
    fun `a repository says how many are with their epic, and stays when all are`() {
        val byRepo = HerdControls(HerdLayout(byRepo = true))
        val repo = sections(ui(busy, byRepo)).filterIsInstance<HerdSection.Repo>().single()
        assertEquals(4, repo.above, "two of them need the operator")
        assertEquals(everything.counts, repo.counts)
        assertEquals(setOf("idle", "busy", "far busy"), repo.ids().toSet())
        val only = busy.copy(herd = HerdData(listOf(child)), machines = emptyMap())
        val above = sections(ui(only, byRepo)).filterIsInstance<HerdSection.Repo>().single()
        assertEquals(1 to emptyList<String>(), above.above to above.ids())
        val merge = sections(ui(busy, byRepo.copy(status = HerdStatus.Merge))).filterIsInstance<HerdSection.Repo>().single()
        assertEquals(3 to mapOf(HerdStatus.Merge to 3), merge.above to merge.counts)
    }

    @Test
    fun `a number in the header shows what it counts, and hides the rest until it is tapped again`() {
        for (lens in HerdLens.entries) {
            val picked = HerdControls(lens = lens).tallied(HerdStatus.Blocked)
            assertEquals(HerdLens.All to HerdStatus.Blocked, picked.lens to picked.status, lens.name)
            assertNull(picked.tallied(HerdStatus.Blocked).status)
            assertEquals(HerdStatus.Idle, picked.tallied(HerdStatus.Idle).status)
        }
        // There the filter isn't at work, so a tap can't be meant to end it.
        val elsewhere = HerdControls(lens = HerdLens.Next, status = HerdStatus.Blocked).tallied(HerdStatus.Blocked)
        assertEquals(HerdLens.All to HerdStatus.Blocked, elsewhere.lens to elsewhere.status)
    }

    @Test
    fun `a number in a heading and an origin filter the view that is open`() {
        val ready = HerdControls(lens = HerdLens.Ready)
        assertEquals(ready.copy(status = HerdStatus.Merge), ready.counted(HerdStatus.Merge))
        assertEquals(ready, ready.counted(HerdStatus.Merge).counted(HerdStatus.Merge))
        assertEquals(ready.copy(origin = SessionOrigin.Drain), ready.from(SessionOrigin.Drain))
        assertEquals(ready, ready.from(SessionOrigin.Drain).from(SessionOrigin.Drain))
        assertEquals(ready, ready.from(SessionOrigin.Drain).from(null))
    }

    private val calm = live.copy(herd = HerdData(listOf(session("busy", SessionStatus.running)), holds = emptyMap()))

    @Test
    fun `each session is listed once, whatever it belongs to`() {
        for (byRepo in listOf(false, true)) {
            val state = ui(busy, HerdControls(HerdLayout(byRepo = byRepo)))
            val ids = rows(state).ids()
            assertEquals(setOf("idle", "green", "busy", "child", "other", "far", "far busy"), ids.toSet(), "$byRepo")
            assertEquals(ids.distinct(), ids)
            val epic = sections(state).filterIsInstance<HerdSection.Epic>().single()
            assertEquals(listOf("other") to 1, epic.ids() to epic.above)
        }
        // It still counts for its epic.
        val red = busy.copy(herd = busy.herd.copy(git = mapOf("child" to git(checks = ChecksState.failure))))
        val state = herdUiState(listOf(source(red).copy(defaults = mapOf("/repos/a" to null))), HerdControls(), NOW)
        val epic = sections(state).filterIsInstance<HerdSection.Epic>().single()
        assertTrue("child" in state.needs!!.rows.map { it.row.card.id } && "child" !in epic.ids())
        assertEquals(1, epic.group.cues.ciFailed)
    }

    @Test
    fun `the working ones come before those that rest`() {
        val feed = live.copy(herd = HerdData(listOf(session("rest"), session("work", SessionStatus.running))))
        val working = assertIs<HerdSection.Working>(sections(ui(feed)).single())
        assertEquals(listOf("work", "rest"), working.ids())
        assertEquals(words(R.string.android_herd_on_their_own), working.heading)
        val resting = ui(feed.copy(herd = HerdData(listOf(session("rest")))))
        assertEquals(words(R.string.topbar_idle_label), assertIs<HerdSection.Working>(sections(resting).single()).heading)
    }

    @Test
    fun `those that need the operator come by kind, the waiting ones first`() {
        val feed =
            live.copy(
                herd =
                    HerdData(
                        listOf(session("green"), session("red"), session("asks", SessionStatus.blocked)),
                        git = mapOf("green" to git(), "red" to git(checks = ChecksState.failure), "asks" to git(checks = ChecksState.pending)),
                        holds = mapOf("asks" to HoldReason(HoldCode.blockedMinusMenu)),
                    )
            )
        val state = herdUiState(listOf(source(feed).copy(defaults = mapOf("/repos/a" to null))), HerdControls(), NOW)
        assertEquals(listOf("asks" to Need.Kind.Waits, "red" to Need.Kind.CiFailed, "green" to Need.Kind.Ready), state.needs?.rows?.map { it.row.card.id to it.need.kind })
        assertEquals(3, state.needs?.count)
        assertEquals(emptyList(), sections(state), "and nowhere else")
    }

    @Test
    fun `only what was really read shows that nothing needs the operator`() {
        assertEquals(Needs(), ui(calm).needs)
        assertTrue(ui(calm).needs!!.none)
        fun unread(feed: FeedState) = ui(feed).needs!!.also { assertFalse(it.none) }.unread
        assertEquals(listOf("server $a"), unread(calm.copy(unread = setOf(FeedPart.Holds))))
        assertEquals(listOf("server $a"), unread(calm.copy(unread = setOf(FeedPart.Blocks))))
        assertEquals(listOf("server $a"), unread(calm.copy(live = false)))
        assertEquals(listOf("server $b"), both(calm, FeedState(problem = ServerProblem.Unreachable)).needs?.unread)
        val machine = MachineHerd(far.host!!, SessionConnection(SessionConnection.State.disconnected, 1), HerdData(listOf(far)))
        assertEquals(listOf("MacBook"), unread(calm.copy(machines = mapOf("mac" to machine))))
        val newer = calm.copy(herd = calm.herd.copy(holds = mapOf("busy" to HoldReason(HoldCode.unknown_default_open_api))))
        assertEquals(Needs(unsure = true), ui(newer).needs)
        assertNull(ui(FeedState()).needs)
        assertNull(ui(calm, HerdControls(lens = HerdLens.Ready)).needs)
    }

    @Test
    fun `a filter says how many it keeps out`() {
        val state = ui(controls = HerdControls(repo = "b"))
        assertEquals(0 to 1, state.needs!!.count to state.needs.outside)
        assertFalse(state.needs.none)
        assertEquals(1 to 0, ui(controls = HerdControls(repo = "a")).needs!!.let { it.count to it.outside })
    }

    @Test
    fun `a session that is held stays where it was and isn't counted`() {
        val done = live.copy(herd = herd.copy(sessions = herd.sessions.map { if (it.id == "99") it.copy(status = SessionStatus.running) else it }))
        val held = HerdControls(held = mapOf(SessionKey(a, "99") to Need.Kind.Waits))
        val state = ui(done, held)
        assertEquals(listOf("99"), state.needs?.rows?.map { it.row.card.id })
        assertEquals(0, state.needs?.count)
        assertEquals(1, rows(state).count { it.card.id == "99" })
        assertEquals(listOf("80", "99"), sections(ui(done)).first().ids())
        val gone = ui(done.copy(herd = done.herd.copy(sessions = emptyList())), held)
        assertEquals(emptyList(), gone.needs?.rows)
    }

    @Test
    fun `a server that isn't set up says so while it answers`() {
        val fresh = FeedState(HerdData(setupPending = true), loaded = true, live = true)
        assertEquals(listOf(false, true), both(live, fresh).servers.map { it.setupPending })
        assertEquals(listOf(false), ui(fresh.copy(live = false)).servers.map { it.setupPending })
    }

    @Test
    fun `waiting tasks show among all sessions, each at its server`() {
        val waits = herd.copy(dispatches = listOf(dispatch()))
        val sources = listOf(source(FeedState(waits, loaded = true, live = true), a), source(live, b))
        fun waiting(controls: HerdControls) = herdUiState(sources, controls, NOW).waiting.mapValues { (_, tasks) -> tasks.map { it.id } }
        assertEquals(mapOf(a to listOf("d1")), waiting(HerdControls()))
        assertEquals(emptyMap(), waiting(HerdControls(lens = HerdLens.Ready)))
        assertEquals(emptyMap(), waiting(HerdControls(repo = "a")), "it has no repository to filter by")
        val alone = ui(FeedState(HerdData(dispatches = listOf(dispatch())), loaded = true, live = true))
        assertEquals(emptyList(), sections(alone), "the list isn't empty")
    }

    @Test
    fun `the command bar finds every session, whatever is shown`() {
        val all = live.copy(herd = herd.copy(sessions = herd.sessions + session("old", SessionStatus.archived)))
        for (lens in HerdLens.entries) {
            val state = ui(all, HerdControls(lens = lens, repo = "b"))
            assertEquals(listOf("01", "80", "72", "99"), state.searchable.map { it.key.session }, lens.name)
            assertEquals(listOf("a", "b"), state.repos.map { it.name })
        }
        val host = SessionHost("ib", "machine", InstancePlatform.linux)
        val machine = MachineHerd(host, SessionConnection(SessionConnection.State.connected, 1), HerdData(listOf(session("far").copy(host = host))))
        val mirrored = ui(live.copy(machines = mapOf("ib" to machine)), HerdControls(lens = HerdLens.Ready))
        assertTrue(mirrored.searchable.any { it.key == SessionKey(a, "far") })
        assertEquals(mapOf(a to setOf("01", "80", "72", "99", "far")), mirrored.pinSources.sessions)
    }

    @Test
    fun `a session needs the operator when it is blocked or its autopilot stopped`() {
        val paused = session("paused").copy(autopilotPaused = true)
        val busy = session("busy", SessionStatus.running).copy(autopilotPaused = true)
        val working = session("working", SessionStatus.blocked)
        val feed = live.copy(herd = herd.copy(sessions = herd.sessions + paused + busy + working, workingBlocked = mapOf("working" to true)))
        assertEquals(listOf("99", "paused"), ui(feed).searchable.filter { it.needsYou }.map { it.key.session })
        assertEquals(words(R.string.activity_merged), ui(feed).searchable.first().status)
    }

    @Test
    fun `the command bar knows what can be shelved, and nothing while the list isn't live`() {
        assertEquals(mapOf("01" to false, "80" to true, "72" to false, "99" to false), ui(shelve("80")).searchable.associate { it.key.session to it.shelved })
        assertTrue(ui(shelve("80").copy(live = false)).searchable.let { all -> all.isNotEmpty() && all.all { it.shelved == null } })
    }

    @Test
    fun `a server out of reach vouches for no pin`() {
        assertEquals(emptyMap(), ui(live.copy(live = false)).pinSources.sessions)
        assertEquals(emptyMap(), ui(FeedState(live = true)).pinSources.sessions)
    }

    @Test
    fun `a repository found with the command bar shows its sessions from every view`() {
        // Ready would leave the running one out and call the repository empty.
        val busy = live.copy(herd = HerdData(listOf(session("s", SessionStatus.running, "/repos/busy"))))
        for (lens in HerdLens.entries)
            assertEquals(listOf("s"), sections(ui(busy, HerdControls(lens = lens, status = HerdStatus.Idle, origin = SessionOrigin.Drain).showing("busy"))).flatMap { it.ids() }, lens.name)
    }
}
