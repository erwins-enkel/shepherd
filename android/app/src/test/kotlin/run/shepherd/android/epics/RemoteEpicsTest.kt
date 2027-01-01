package run.shepherd.android.epics

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicChildElsewhere
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.machines.linux
import run.shepherd.android.machines.mac
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd
import run.shepherd.android.ui.HerdContent
import run.shepherd.android.ui.HerdControls
import run.shepherd.android.ui.HerdSection
import run.shepherd.android.ui.ServerEpic
import run.shepherd.android.ui.herdUiState

/** The cases about epics of machines of `IOSEpicGroupingTests.swift`, on the whole list. */
class RemoteEpicsTest {
    private val first = UUID(0, 1)
    private val second = UUID(0, 2)
    private val there = EpicKey("/Users/kai/app", 200)
    private val up = SessionConnection(SessionConnection.State.connected, 1)
    private val down = SessionConnection(SessionConnection.State.disconnected, 12)

    /** #101 is worked on here or on [linux], where it is the session "sent". */
    private val sentChild = child(101, state = EpicChildState.running).copy(elsewhere = EpicChildElsewhere(linux, "sent", null))

    private fun remote(
        children: List<EpicChild> = listOf(sentChild, child(102, listOf(101))),
        status: EpicRunStatus = EpicRunStatus.running,
        drain: DrainStatus = drain(parent = 200, repo = there.repo),
        host: SessionHost = mac,
        connection: SessionConnection = up,
        slug: String? = "owner/app",
    ): RemoteEpic {
        val epic = epic(children, there, "Epic: Far", status)
        return RemoteEpic(
            repoPath = epic.repoPath,
            parentIssueNumber = epic.parentIssueNumber,
            parentTitle = epic.parentTitle,
            source = epic.source,
            children = epic.children,
            warnings = epic.warnings,
            run = epic.run,
            drain = drain,
            host = host,
            connection = connection,
            remoteSlug = slug,
        )
    }

    private fun mirrored(id: String, issue: Long? = null, host: SessionHost = mac, repo: String = there.repo, status: SessionStatus = SessionStatus.running) =
        session(id, status, repo).copy(issueNumber = issue, host = host, connection = up, remoteSlug = "owner/app")

    private fun source(
        epics: List<RemoteEpic> = emptyList(),
        mirrored: List<Session> = emptyList(),
        own: List<Session> = emptyList(),
        server: UUID = first,
        instance: String = "i$server",
        led: Epic? = null,
        herd: HerdData = HerdData(),
    ): HerdSource {
        val machines =
            mirrored.groupBy { it.host!! }.entries.associate { (host, sessions) -> host.instanceId to MachineHerd(host, up, herd.copy(sessions = sessions)) }
        val drains = led?.let { mapOf(it.repoPath to drain(parent = it.parentIssueNumber, repo = it.repoPath)) }
        val feed = FeedState(HerdData(own, drain = drains), machines, epics.groupBy { it.host.instanceId }, loaded = true, live = true)
        return HerdSource(server, "$server", instance, feed, led?.let { mapOf(it.key to EpicEntry(it, read = 1)) }.orEmpty())
    }

    private fun sections(vararg sources: HerdSource, controls: HerdControls = HerdControls()): List<HerdSection> {
        val content = herdUiState(sources.toList(), controls, NOW).content
        return if (content is HerdContent.Empty) emptyList() else assertIs<HerdContent.Sections>(content).sections
    }

    private fun List<HerdSection>.epics() = filterIsInstance<HerdSection.Epic>()

    private fun List<HerdSection>.others() = filter { it !is HerdSection.Epic }.flatMap { it.ids() }

    private fun HerdSection.ids() = rows.map { it.card.id }

    @Test
    fun `a machine's epic has its sessions and says where it runs`() {
        val all = sections(source(listOf(remote(connection = down)), listOf(mirrored("child", 101), mirrored("other", 7))))
        val section = all.epics().single()
        assertEquals(listOf("child"), section.ids())
        assertEquals(101, section.rows.single().chain?.number)
        assertEquals(ServerEpic(first, there, "mac"), section.epic)
        assertEquals("MacBook", section.group.remote?.host?.name)
        assertTrue(assertNotNull(section.group.remote).disconnected)
        assertEquals("app", section.group.repo)
        assertEquals(listOf("other"), all.others())
    }

    @Test
    fun `only a session of that machine, checkout and a child belongs to it`() {
        val strangers =
            listOf(
                mirrored("ended", 101, status = SessionStatus.archived),
                mirrored("path", 101, repo = "/other"),
                mirrored("parent", 200),
                mirrored("machine", 101, host = linux),
            )
        val own = session("local", SessionStatus.running, there.repo).copy(issueNumber = 101, epicParent = null)
        val epic = sections(source(listOf(remote()), strangers, listOf(own))).epics().single()
        assertTrue(epic.group.sessionless)
        assertEquals(emptyList(), epic.rows)
    }

    @Test
    fun `a child the epic names counts whatever it works on`() {
        val named = listOf(child(101, state = EpicChildState.running, session = "routed"))
        assertEquals(listOf("routed"), sections(source(listOf(remote(named)), listOf(mirrored("routed", 5, repo = "/other")))).epics().single().ids())
    }

    @Test
    fun `a machine connected to the phone shows its epics itself`() {
        val through = source(listOf(remote()))
        assertEquals(1, sections(through).epics().size)
        val direct = source(server = second, instance = "mac")
        assertEquals(emptyList(), sections(through, direct).epics())
        val unread = HerdSource(second, "b", "mac", FeedState())
        assertEquals(1, sections(through, unread).epics().size, "before it has a list it hides nothing")
    }

    @Test
    fun `two servers with the same machine show its epic once, from the one that reaches it`() {
        val child = listOf(mirrored("child", 101))
        fun shown(a: SessionConnection, b: SessionConnection) =
            sections(source(listOf(remote(connection = a)), child), source(listOf(remote(connection = b)), child, server = second)).epics()
        assertEquals(listOf(first to listOf("child")), shown(up, up).map { it.server to it.ids() })
        assertEquals(listOf(second to listOf("child")), shown(down, up).map { it.server to it.ids() })
    }

    @Test
    fun `without a session it shows only under All and only while it runs`() {
        fun shown(epic: RemoteEpic, controls: HerdControls = HerdControls()) = sections(source(listOf(epic)), controls = controls).epics()
        assertTrue(shown(remote()).single().group.sessionless)
        assertEquals(1, shown(remote(status = EpicRunStatus.paused)).size)
        assertEquals(emptyList(), shown(remote(status = EpicRunStatus.idle)))
        assertEquals(emptyList(), shown(remote(listOf(child(101, state = EpicChildState.merged)))))
        assertEquals(emptyList(), shown(remote(), HerdControls(lens = HerdLens.Ready)))
    }

    @Test
    fun `a filter leaves only the epics with a session it shows`() {
        val running = HerdControls(status = HerdStatus.Running)
        assertEquals(emptyList(), sections(source(listOf(remote())), controls = running).epics())
        val works = source(listOf(remote()), listOf(mirrored("far", 101)))
        assertEquals(listOf("far"), sections(works, controls = running).epics().flatMap { it.ids() })
        assertEquals(emptyList(), sections(works, controls = HerdControls(status = HerdStatus.Blocked)).epics())
    }

    @Test
    fun `the repository filter goes by the project's name`() {
        val own = listOf(session("x", repo = "/repos/app"), session("y", repo = "/repos/other"))
        fun shown(repo: String, slug: String?) =
            sections(source(listOf(remote(slug = slug)), own = own), controls = HerdControls(repo = repo)).epics().size
        assertEquals(1, shown("app", "owner/app"))
        assertEquals(0, shown("other", "owner/app"))
        assertEquals(1, shown("other", "owner/other"))
        assertEquals(1, shown("app", null), "then its checkout names it")
    }

    private val led = epic(listOf(sentChild, child(102, state = EpicChildState.running)), calendar)

    @Test
    fun `a child an own epic sent to a machine joins that epic`() {
        val own = session("here", SessionStatus.running, calendar.repo).copy(epicParent = 193, issueNumber = 102)
        val all = sections(source(mirrored = listOf(mirrored("sent", host = linux)), own = listOf(own), led = led))
        val section = all.epics().single()
        assertEquals(listOf("here", "sent"), section.ids())
        assertEquals(listOf<Long?>(102, 101), section.rows.map { it.chain?.number })
        assertNull(section.group.remote)
        assertEquals(ServerEpic(first, calendar), section.epic)
        assertEquals(emptyList(), all.others())
    }

    @Test
    fun `an own epic whose children are all elsewhere isn't without sessions`() {
        val sent = source(mirrored = listOf(mirrored("sent", host = linux)), led = led)
        assertFalse(sections(sent).epics().single().group.sessionless)
        // The filter has the say over the epic's repository, not that of its session.
        assertEquals(emptyList(), sections(sent, controls = HerdControls(repo = "app")).epics())
        assertEquals(listOf("sent"), sections(sent, controls = HerdControls(repo = "app")).others())
    }

    @Test
    fun `a shelved child leaves its epic on a machine too, sent there or led there`() {
        val sent = sections(source(mirrored = listOf(mirrored("sent", host = linux).copy(shelved = true)), led = led))
        val there = sections(source(listOf(remote()), listOf(mirrored("child", 101).copy(shelved = true))))
        assertEquals(listOf("sent"), sent.others())
        assertEquals(listOf("child"), there.others())
        assertEquals(emptyList(), (sent + there).epics(), "somebody works on them")
    }

    @Test
    fun `under its own repository an epic keeps a child from a checkout with another name`() {
        val here = session("here", repo = calendar.repo)
        val source = source(mirrored = listOf(mirrored("sent", host = linux)), own = listOf(here), led = led)
        val filter = HerdControls(repo = HerdPartition.repoName(calendar.repo))
        val all = sections(source, controls = filter)
        assertEquals(listOf("sent"), all.epics().single().ids())
        assertEquals(listOf("here"), all.others())
        assertEquals(emptyList(), sections(source, controls = filter.copy(status = HerdStatus.Blocked)).epics())
        assertEquals(emptyList(), sections(source, controls = filter.copy(lens = HerdLens.Ready)).epics())
    }

    @Test
    fun `an epic that doesn't lead its repository any more has nobody at work`() {
        val source = source(mirrored = listOf(mirrored("sent", host = linux)), led = led)
        val idle = source.copy(feed = source.feed.copy(herd = source.feed.herd.copy(drain = emptyMap())))
        assertEquals(emptyList(), sections(idle).epics())
        assertEquals(listOf("sent"), sections(idle).others())
    }

    @Test
    fun `a session with that id on another machine isn't the one sent`() {
        val all = sections(source(mirrored = listOf(mirrored("sent")), led = led))
        assertEquals(listOf("sent"), all.others())
    }

    @Test
    fun `a machine's epic can send a child on, also to one the phone is connected to`() {
        val through = source(listOf(remote()), listOf(mirrored("sent", host = linux)))
        assertEquals(listOf("sent"), sections(through).epics().single().ids())
        val worker = source(own = listOf(session("sent", SessionStatus.running, "/w/app")), server = second, instance = "linux")
        val all = sections(source(listOf(remote())), worker)
        assertEquals(listOf("sent"), all.epics().single().ids())
        assertEquals(second, all.epics().single().rows.single().key.server)
        assertEquals(emptyList(), all.others())
    }

    @Test
    fun `an own epic that sent the child comes before the machine's`() {
        val child = sentChild.copy(elsewhere = EpicChildElsewhere(mac, "child", null))
        val own = led.copy(children = listOf(child))
        val all = sections(source(listOf(remote()), listOf(mirrored("child", 101)), led = own)).epics()
        assertEquals(listOf("child"), all.single { it.group.remote == null }.ids())
        assertTrue(all.single { it.group.remote != null }.group.sessionless)
    }

    @Test
    fun `work a machine's epic has is done and noted`() {
        val done = listOf(child(101).copy(integratedPrNumber = 77), child(102))
        val merged = HerdData(git = mapOf("child" to git(PrState.merged).copy(number = 77)))
        val all = sections(source(listOf(remote(done)), listOf(mirrored("child", 101)), herd = merged))
        assertTrue(all.epics().single().group.sessionless)
        assertEquals(IntegratedNote(200, mac), all.filterIsInstance<HerdSection.Stage>().single().rows.single().note)
    }

    @Test
    fun `of what holds it only a session can be opened, if it is listed`() {
        fun hold(drain: DrainStatus, vararg listed: String) = remote(drain = drain).hold { it in listed }
        val blocked = drain("blocked", "TASK-07", 200, repo = there.repo)
        assertEquals(listOf(EpicHold.Action.OpenSession("s-7")), hold(blocked, "s-7")?.actions)
        assertEquals(emptyList(), hold(blocked)?.actions)
        for (reason in listOf("usage", "awaiting_approval", "epic_base_conflict", "bootstrap_incomplete", "epic_claim_orphaned"))
            assertEquals(emptyList(), assertNotNull(hold(drain(reason, "7", 200, repo = there.repo), "s-7")).actions, reason)
    }

    @Test
    fun `a step leads to its session wherever that runs`() {
        val feed = source(listOf(remote()), listOf(mirrored("sent", host = linux), mirrored("child", 102)), listOf(session("home"))).feed
        fun of(child: EpicChild, host: String?) = EpicRules.session(child, there.repo, feed, "self", host)?.id
        assertEquals("sent", of(sentChild, null))
        assertEquals("sent", of(sentChild, "mac"))
        assertEquals("child", of(child(102), "mac"))
        assertNull(of(child(102), null), "the same path here is another checkout")
        val self = SessionHost("self", "Server", linux.platform)
        assertEquals("home", of(sentChild.copy(elsewhere = EpicChildElsewhere(self, "home", null)), "mac"))
        assertNull(of(sentChild.copy(elsewhere = EpicChildElsewhere(mac, "home", null)), "mac"))
        assertEquals("TASK-sent", EpicRules.task(sentChild, mirrored("sent", host = linux)))
        // The server's own session opens under an id that both have.
        val twice = source(mirrored = listOf(mirrored("sent", host = linux)), own = listOf(session("sent"))).feed
        assertNull(EpicRules.session(sentChild, there.repo, twice, "self", "mac"))
    }
}
