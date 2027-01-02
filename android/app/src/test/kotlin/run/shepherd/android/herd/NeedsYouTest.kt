package run.shepherd.android.herd

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.AutoMergeWait
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ClaudeShipSignal
import run.shepherd.android.api.models.GhPermissionRequest
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.api.models.HoldReason
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.epics.drain
import run.shepherd.android.herd.Need.Kind
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.NextStep
import run.shepherd.android.repo.config
import run.shepherd.android.server.FeedPart
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd
import run.shepherd.android.server.MachinePart

class NeedsYouTest {
    private val repo = "/repos/a"
    private val plain = config()
    private val piloted = config("autopilotEnabled" to true)
    private val fullAuto = config("autopilotEnabled" to true, "autoMergeEnabled" to true)
    private val red = git(checks = ChecksState.failure)
    private val quiet = NeedsYou.Turn()
    private val undecided = NeedsYou.Turn(unsure = true)

    private fun turn(
        session: Session,
        herd: HerdData = HerdData(),
        defaults: Map<String, RepoConfig?> = mapOf(repo to plain),
        unread: Set<FeedPart> = emptySet(),
    ): NeedsYou.Turn {
        val data = herd.copy(sessions = listOf(session), holds = if (FeedPart.Holds in unread) herd.holds else herd.holds.orEmpty())
        val source = HerdSource(UUID(0, 1), "server", "i", FeedState(data, loaded = true, live = true, unread = unread), defaults = defaults)
        return NeedsYou.of(Listed(source, session, null, NOW))
    }

    private fun kind(
        session: Session,
        herd: HerdData = HerdData(),
        defaults: Map<String, RepoConfig?> = mapOf(repo to plain),
        unread: Set<FeedPart> = emptySet(),
    ) = turn(session, herd, defaults, unread).need?.kind

    private fun held(code: HoldCode, git: run.shepherd.android.api.models.GitState? = null) =
        HerdData(holds = mapOf("s1" to HoldReason(code)), git = listOfNotNull(git?.let { "s1" to it }).toMap())

    private fun train(code: MergeWaitCode, git: run.shepherd.android.api.models.GitState = git()) =
        HerdData(git = mapOf("s1" to git), autoMerge = mapOf(repo to AutoMergeStatus(repo, true, null, null, null, listOf(AutoMergeWait("s1", code)))))

    private val auto = HerdData(git = mapOf("s1" to git()), autoMerge = emptyMap())

    @Test
    fun `a hold counts when it waits for the operator and the agent rests`() {
        for (code in HoldCode.entries - HoldCode.unknown_default_open_api) {
            assertEquals(Kind.Waits.takeIf { code in Holds.awaiting }, kind(session(), held(code)), code.value)
            assertEquals(Kind.Waits.takeIf { code in Holds.requests }, kind(session(status = SessionStatus.running), held(code)), "$code while working")
        }
        assertEquals(Need(Kind.Waits, words(R.string.hold_halted_error)), turn(session(), held(HoldCode.haltedMinusError)).need)
        // Unlike the wash of the web app's card.
        assertEquals(Kind.Waits, kind(session().copy(readyToMerge = true), held(HoldCode.blockedMinusMenu, git())))
    }

    @Test
    fun `a blocked session with an open pull request waits, whatever its CI does`() {
        for (checks in listOf(ChecksState.pending, ChecksState.failure, ChecksState.success))
            assertEquals(Kind.Waits, kind(session(status = SessionStatus.blocked), held(HoldCode.blockedMinusMenu, git(checks = checks))), checks.value)
    }

    @Test
    fun `a blocked session waits before the server says what for`() {
        assertEquals(Need(Kind.Waits, words(R.string.hold_blocked_generic)), turn(session(status = SessionStatus.blocked)).need)
    }

    @Test
    fun `what is put away, merged or only a terminal never needs anyone`() {
        val hold = held(HoldCode.blockedMinusMenu)
        for (session in listOf(session().copy(shelved = true), session(status = SessionStatus.archived), session().copy(terminal = true)))
            assertEquals(quiet, turn(session, hold))
        assertEquals(quiet, turn(session(), held(HoldCode.blockedMinusMenu, git(PrState.merged))))
    }

    @Test
    fun `a paused autopilot hands the session back once the agent rests`() {
        val paused = session().copy(autopilotPaused = true, autopilotQuestion = "Which one?")
        assertEquals(Need(Kind.Waits, Words.Plain("Which one?")), turn(paused).need)
        assertEquals(quiet, turn(paused.copy(status = SessionStatus.running)))
    }

    @Test
    fun `without the holds the app goes by what it reads besides`() {
        val none = setOf(FeedPart.Holds)
        assertEquals(words(R.string.hold_blocked_generic), turn(session(status = SessionStatus.blocked), unread = none).need?.reason)
        val block = mapOf("s1" to BlockReason(BlockReason.Shape.menu, emptyList(), emptyList()))
        assertEquals(words(R.string.hold_blocked_menu), turn(session(status = SessionStatus.blocked), HerdData(blocks = block), unread = none).need?.reason)
        // The last known hold may be over.
        assertEquals(quiet, turn(session(), held(HoldCode.haltedMinusError), unread = none))
        val asks = HerdData(ghRequests = mapOf("s1" to GhPermissionRequest("r", GhPermissionRequest.Permission.workflows, "CI", emptyList(), 1)))
        assertEquals(Kind.Waits, kind(session(status = SessionStatus.running), asks, unread = none))
    }

    @Test
    fun `a hold this app doesn't know is not listed, but leaves it unsure`() {
        assertEquals(undecided, turn(session(), held(HoldCode.unknown_default_open_api)))
        val ready = turn(session(), held(HoldCode.unknown_default_open_api, git()))
        assertEquals(Kind.Ready to true, ready.need?.kind to ready.unsure)
    }

    @Test
    fun `what only the operator can clear for the merge train is listed, ready or not`() {
        for (on in listOf(false, true)) {
            val session = session().copy(readyToMerge = on)
            val config = mapOf(repo to fullAuto)
            val reason = words(R.string.hold_automerge_held, words(R.string.automergebanner_rebase_cap))
            // The server calls this one `train-error`, which no hold of the operator is.
            val capped = train(MergeWaitCode.rebase_cap).copy(holds = mapOf("s1" to HoldReason(HoldCode.trainMinusError)))
            assertEquals(Need(Kind.Ready, reason), turn(session, capped, config).need, "$on")
            for (code in listOf(HoldCode.automergeMinusHeld, HoldCode.manualMinusSteps))
                assertEquals(Kind.Ready, kind(session, auto.copy(holds = mapOf("s1" to HoldReason(code))), config), "$code $on")
        }
        assertEquals(Kind.Waits, kind(session(), train(MergeWaitCode.signoff, red), mapOf(repo to fullAuto)))
        for (code in listOf(MergeWaitCode.checks_pending, MergeWaitCode.queued, MergeWaitCode.behind))
            assertEquals(quiet, turn(session(), train(code), mapOf(repo to fullAuto)), code.value)
        assertEquals(quiet, turn(session(status = SessionStatus.running), train(MergeWaitCode.signoff), mapOf(repo to fullAuto)))
    }

    /** What the row passes on has to agree with why it is listed: no step is offered twice, and none is missing. */
    private fun mode(session: Session, defaults: Map<String, RepoConfig?>) =
        MergeRowRules.nextStep(MergeKind.CiFailed, NeedsYou.autopilotFixesCi(session, defaults) == true, reviewing = false, live = true).mode

    @Test
    fun `red CI is listed unless autopilot repairs it`() {
        val failed = HerdData(git = mapOf("s1" to red))
        fun check(expected: Kind?, session: Session, config: RepoConfig = plain) {
            assertEquals(expected, kind(session, failed, mapOf(repo to config)))
            assertEquals(if (expected == null) NextStep.Mode.Passive else NextStep.Mode.Button, mode(session, mapOf(repo to config)))
        }
        check(Kind.CiFailed, session())
        check(null, session(), piloted)
        check(null, session().copy(autopilotEnabled = true))
        check(Kind.CiFailed, session().copy(autopilotEnabled = false), piloted)
        check(null, session().copy(autopilotComplete = true), piloted)
        check(Kind.CiFailed, session().copy(autopilotComplete = true, landingRepair = true), piloted)
        check(null, session().copy(landingRepair = true), piloted)
        assertEquals(quiet, turn(session(status = SessionStatus.running), failed))
        // Handed back: there is a question to answer first.
        assertEquals(Kind.Waits, kind(session().copy(autopilotPaused = true), failed, mapOf(repo to piloted)))
    }

    @Test
    fun `while the repository's settings are read nobody knows, and when they can't be it is listed`() {
        val failed = HerdData(git = mapOf("s1" to red))
        assertEquals(undecided, turn(session(), failed, emptyMap()))
        assertEquals(Kind.CiFailed, kind(session(), failed, mapOf(repo to null)))
        assertEquals(Kind.CiFailed, kind(session().copy(autopilotEnabled = false), failed, emptyMap()))
        assertEquals(undecided, turn(session(), auto, emptyMap()))
        assertEquals(Kind.Ready, kind(session(), auto, mapOf(repo to null)))
    }

    @Test
    fun `PR Steward's repairs are its own only where the repository leaves them to it`() {
        val watched = HerdData(git = mapOf("s1" to red.copy(claudeShip = ClaudeShipSignal(stewardWatching = true))))
        assertEquals(null, kind(session(), watched, mapOf(repo to config("claudeShipStewardDefer" to true))))
        assertEquals(Kind.CiFailed, kind(session(), watched))
        assertEquals(undecided, turn(session().copy(autopilotEnabled = false), watched, emptyMap()))
    }

    @Test
    fun `a ready pull request is listed unless Shepherd merges it`() {
        assertEquals(Kind.Ready, kind(session(), auto))
        assertEquals(quiet, turn(session(), auto, mapOf(repo to fullAuto)))
        assertEquals(Kind.Ready, kind(session().copy(autoMergeEnabled = false), auto, mapOf(repo to fullAuto)))
        assertEquals(Kind.Ready, kind(session(), auto, mapOf(repo to piloted)))
        assertEquals(quiet, turn(session().copy(autoMergeEnabled = true), auto, mapOf(repo to piloted)))
        assertEquals(Kind.Ready, kind(session(), auto, mapOf(repo to config("autopilotEnabled" to true, "autoMergeEnabled" to true, "draftMode" to true))))
        assertEquals(Kind.Ready, kind(session().copy(agentProvider = AgentProvider.codex, isolated = false), auto, mapOf(repo to fullAuto)))
        // Whether the train runs at all wasn't read.
        assertEquals(Kind.Ready, kind(session(), auto, mapOf(repo to fullAuto), setOf(FeedPart.AutoMerge)))
        assertEquals(quiet, turn(session(), auto.copy(git = mapOf("s1" to git().copy(inMergeQueue = true)))))
    }

    @Test
    fun `an epic's own step is listed unless its run merges it`() {
        val child = session().copy(epicParent = 193, auto = true)
        val drained = auto.copy(drain = mapOf(repo to drain(repo = repo)))
        assertEquals(quiet, turn(child, drained))
        assertEquals(Kind.Ready, kind(child.copy(auto = false), drained), "started by hand")
        assertEquals(Kind.Ready, kind(child, auto.copy(drain = mapOf(repo to drain(repo = repo).copy(enabled = false)))))
        assertEquals(Kind.Ready, kind(child, auto))
        assertEquals(Kind.Ready, kind(child, drained, unread = setOf(FeedPart.Drain)))
        assertEquals(Kind.Ready, kind(child.copy(auto = false), drained, mapOf(repo to fullAuto)), "full auto merges no step of an epic")
    }

    private val host = SessionHost("mac", "MacBook", InstancePlatform.macos)
    private val all = MachinePart.entries.toSet()

    private fun mirrored(session: Session, herd: HerdData): NeedsYou.Turn {
        val far = session.copy(host = host)
        val machine = MachineHerd(host, SessionConnection(SessionConnection.State.connected, 1), herd.copy(sessions = listOf(far)), seen = all)
        val source = HerdSource(UUID(0, 1), "server", "i", FeedState(HerdData(holds = emptyMap()), loaded = true, live = true), defaults = mapOf(repo to fullAuto))
        return NeedsYou.of(Listed(source, far, machine, NOW))
    }

    @Test
    fun `a machine doesn't pass on what its automation does, so only the session's own word counts`() {
        assertEquals(Kind.Waits, mirrored(session(status = SessionStatus.blocked), HerdData()).need?.kind)
        assertEquals(Kind.CiFailed, mirrored(session(), HerdData(git = mapOf("s1" to red))).need?.kind)
        assertEquals(quiet, mirrored(session().copy(autopilotEnabled = true), HerdData(git = mapOf("s1" to red))))
        assertEquals(Kind.Ready, mirrored(session(), HerdData(git = mapOf("s1" to git()))).need?.kind)
        assertEquals(Kind.Ready, mirrored(session().copy(epicParent = 1, auto = true), HerdData(git = mapOf("s1" to git()))).need?.kind)
    }

    @Test
    fun `a server is known once everything the rule goes by was read`() {
        fun known(feed: FeedState) = NeedsYou.known(HerdSource(UUID(0, 1), "server", "i", feed))
        val feed = FeedState(loaded = true, live = true)
        assertTrue(known(feed))
        assertTrue(known(feed.copy(unread = setOf(FeedPart.Recaps))))
        for (part in listOf(FeedPart.Git, FeedPart.Holds, FeedPart.Blocks, FeedPart.WorkingBlocked, FeedPart.AutoMerge, FeedPart.Drain))
            assertFalse(known(feed.copy(unread = setOf(part))), part.name)
        assertFalse(known(feed.copy(live = false)) || known(feed.copy(loaded = false)))
        val machine = MachineHerd(host, SessionConnection(SessionConnection.State.connected, 1), seen = all)
        assertTrue(NeedsYou.known(machine))
        assertFalse(NeedsYou.known(machine.copy(unread = setOf(MachinePart.Blocks))))
        assertFalse(NeedsYou.known(machine.copy(connection = SessionConnection(SessionConnection.State.disconnected, 1))))
    }
}
