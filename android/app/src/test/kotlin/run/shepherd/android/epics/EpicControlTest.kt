package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixOption
import run.shepherd.android.api.models.EpicAutoFixResult
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.epics.EpicHold.Action
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.server.BaseHold
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** The cases of `IOSEpicControlTests.swift` about what is sent, and those of the takeover and the approval. */
@OptIn(ExperimentalCoroutinesApi::class)
class EpicControlTest {
    private val server = FakeEpics()
    private val feed = MutableStateFlow(FeedState(loaded = true, live = true))
    private var rereads = 0
    private val running = """patch 193 {"status":"running"}"""

    private class Context(val control: EpicControl, val directory: EpicDirectory) {
        val entry
            get() = directory.entries.value[calendar]

        val failure: Words?
            get() = control.feedback?.takeIf { it.tone == Feedback.Tone.Failed }?.text
    }

    private fun test(block: suspend TestScope.(Context) -> Unit) =
        runTest(UnconfinedTestDispatcher()) {
            val directory = EpicDirectory(server, feed, backgroundScope) { 0 }
            directory.open(calendar)
            val control = EpicControl(calendar, server, directory, feed, { rereads++ }, backgroundScope)
            block(Context(control, directory))
        }

    private fun held(status: DrainStatus) {
        feed.value = feed.value.copy(herd = HerdData(drain = mapOf(status.repoPath to status)))
    }

    private fun leads(vararg leaders: Long?) {
        val next = ArrayDeque(leaders.toList())
        server.drain = { listOf(drain(leader = if (next.size > 1) next.removeFirst() else next.first())) }
    }

    private fun offline(): Nothing = throw ServerProblemException(ServerProblem.Unreachable)

    @Test
    fun `without knowing who leads nothing is started`() = test {
        server.drain = { offline() }
        it.control.perform(EpicRules.Action.Resume)
        assertNotNull(it.failure)
        assertNull(it.control.takeover)
        it.control.update(EpicRunPatch(mode = EpicRunPatch.Mode.auto, status = EpicRunPatch.Status.running))
        assertNotNull(it.failure)
        assertEquals(emptyList(), server.writes)
        assertFalse(it.control.busy)
    }

    @Test
    fun `it starts without asking when nobody else leads`() = test {
        for (leader in listOf(null, 193L)) {
            leads(leader)
            it.control.perform(EpicRules.Action.Resume)
        }
        server.drain = { emptyList() }
        it.control.perform(EpicRules.Action.Resume)
        assertEquals(List(3) { running }, server.writes)
        assertNull(it.control.takeover)
    }

    @Test
    fun `another leader is only superseded as the operator says`() = test {
        leads(42)
        it.control.perform(EpicRules.Action.Resume)
        assertEquals(42, it.control.takeover?.leader)
        it.control.cancelTakeover()
        it.control.supersede(EpicServer.Supersede.Drop)
        assertEquals(emptyList(), server.writes, "a question that was dismissed has no answer")

        for (how in EpicServer.Supersede.entries) {
            it.control.perform(EpicRules.Action.Resume)
            it.control.supersede(how)
            assertEquals("$running $how", server.writes.last())
            assertNull(it.control.takeover)
        }
        assertEquals(2, server.writes.size)
    }

    @Test
    fun `an answer counts only for the leader it was about`() = test {
        leads(42, 50, 50, null)
        it.control.perform(EpicRules.Action.Resume)
        it.control.supersede(EpicServer.Supersede.Requeue)
        assertEquals(50, it.control.takeover?.leader, "another one leads by now")
        assertEquals(emptyList(), server.writes)
        it.control.supersede(EpicServer.Supersede.Requeue)
        assertEquals(listOf("$running Requeue"), server.writes)
        leads(42, null)
        it.control.perform(EpicRules.Action.Resume)
        it.control.supersede(EpicServer.Supersede.Drop)
        assertEquals(running, server.writes.last(), "nobody is left to supersede")
    }

    @Test
    fun `an answer is not carried out when the leader can't be read`() = test {
        leads(42)
        it.control.perform(EpicRules.Action.Resume)
        server.drain = { offline() }
        it.control.supersede(EpicServer.Supersede.Drop)
        assertNotNull(it.failure)
        assertEquals(emptyList(), server.writes)
    }

    @Test
    fun `a leader that came in between is asked about`() = test {
        leads(null, 42)
        server.patch = { Written.Refused(EpicServer.CONFLICT, "another epic leads") }
        it.control.perform(EpicRules.Action.Resume)
        assertEquals(42, it.control.takeover?.leader)
        assertNull(it.failure)
        leads(null)
        it.control.cancelTakeover()
        it.control.perform(EpicRules.Action.Resume)
        assertNull(it.control.takeover)
        assertEquals(listOf(words(R.string.epic_update_failed), Words.Plain("another epic leads")).joined(": "), it.failure)
    }

    @Test
    fun `pausing, stopping and settings don't ask who leads`() = test {
        server.drain = { offline() }
        it.control.perform(EpicRules.Action.Pause)
        it.control.stop()
        it.control.update(EpicRunPatch(mode = EpicRunPatch.Mode.auto))
        it.control.update(EpicRunPatch())
        assertEquals(
            listOf("""patch 193 {"status":"paused"}""", """patch 193 {"status":"idle"}""", """patch 193 {"mode":"auto"}"""),
            server.writes,
        )
        assertFalse("drain" in server.reads)
    }

    @Test
    fun `the answer is shown, or else the epic is read again`() = test {
        val paused = epic193(EpicRunStatus.paused)
        server.patch = { Written.Done(paused) }
        it.control.perform(EpicRules.Action.Pause)
        assertEquals(paused, it.entry?.epic)
        server.patch = { Written.Done(null) }
        it.control.perform(EpicRules.Action.Pause)
        assertEquals(epic193(), it.entry?.epic)
    }

    @Test
    fun `a write that fails keeps the epic and says why`() = test {
        for (result in listOf(Written.Refused("bad", "no"), Written.Offline, Written.Lost)) {
            server.patch = { result }
            it.control.perform(EpicRules.Action.Pause)
            assertNotNull(it.control.feedback)
            assertEquals(epic193(), it.entry?.epic)
        }
        assertEquals(Feedback.Tone.Warning, it.control.feedback?.tone, "a lost answer is not a failure")
    }

    @Test
    fun `nothing is sent without a connection or while something is on its way`() = test {
        val answer = CompletableDeferred<Unit>()
        server.patch = {
            answer.await()
            Written.Done(null)
        }
        it.control.perform(EpicRules.Action.Pause)
        assertTrue(it.control.busy)
        it.control.stop()
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(1, server.writes.size)
        answer.complete(Unit)
        held(drain("epic_claim_orphaned", "188"))
        feed.value = feed.value.copy(live = false)
        it.control.perform(EpicRules.Action.Pause)
        it.control.perform(EpicRules.Action.Resume)
        it.control.perform(EpicRules.Action.Approve)
        it.control.resolve(Action.ReleaseClaim(188))
        assertEquals(1, server.writes.size)
        assertNotNull(it.failure)
    }

    @Test
    fun `two taps approve once, and the next one waits for the epic`() {
        val sent = CompletableDeferred<Unit>()
        val read = CompletableDeferred<Unit>()
        test {
            server.approve = {
                sent.await()
                Written.Done(null)
            }
            assertTrue(it.control.canApprove(it.entry))
            it.control.perform(EpicRules.Action.Approve)
            it.control.perform(EpicRules.Action.Approve)
            server.epic = {
                read.await()
                epic193()
            }
            sent.complete(Unit)
            assertFalse(it.control.busy)
            assertFalse(it.control.canApprove(it.entry), "what it started isn't known yet")
            it.control.perform(EpicRules.Action.Approve)
            assertEquals(listOf("approve 193"), server.writes)
            read.complete(Unit)
            assertTrue(it.control.canApprove(it.entry))
        }
    }

    @Test
    fun `after a lost answer nothing is approved until the epic was read again`() = test {
        server.approve = { Written.Lost }
        server.epic = { offline() }
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(Feedback.Tone.Warning, it.control.feedback?.tone)
        held(drain("awaiting_approval", "189"))
        it.control.perform(EpicRules.Action.Approve)
        it.control.resolve(Action.Approve)
        it.directory.install(epic193())
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(1, server.writes.size, "neither a failed read nor an older answer settles it")
        server.epic = { epic193() }
        it.directory.read(calendar)
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(2, server.writes.size)
    }

    @Test
    fun `an approval that never left can be sent again`() = test {
        server.approve = { Written.Offline }
        server.epic = { offline() }
        it.control.perform(EpicRules.Action.Approve)
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(2, server.writes.size)
    }

    @Test
    fun `another epic never gets the approval`() = test {
        for (leader in listOf(42L, null)) {
            leads(leader)
            it.control.perform(EpicRules.Action.Approve)
            assertEquals(
                if (leader != null) words(R.string.epic_run_winding_leader, leader) else words(R.string.epic_run_no_leader),
                it.failure,
            )
        }
        server.drain = { offline() }
        it.control.perform(EpicRules.Action.Approve)
        assertNotNull(it.failure)
        assertEquals(emptyList(), server.writes)
    }

    @Test
    fun `without a ready child there is nothing to approve`() = test {
        val next = epic193().let { e -> e.copy(children = e.children.map { c -> if (c.isReady) c.copy(state = EpicChildState.running) else c }) }
        server.approve = { Written.Done(next) }
        server.epic = { next }
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(next, it.entry?.epic)
        it.control.perform(EpicRules.Action.Approve)
        assertEquals(1, server.writes.size)
    }

    @Test
    fun `a hold does only what it offers, and is read again`() = test {
        held(drain("epic_base_conflict", "epic/193"))
        it.control.resolve(Action.ContinueBase(BaseHold.Predecessor))
        it.control.resolve(Action.LiftUsage)
        it.control.resolve(Action.ReleaseClaim(188))
        assertEquals(emptyList(), server.writes)
        it.control.resolve(Action.ResolveBase)
        assertEquals(1, rereads)
        it.control.resolve(Action.ContinueBase(BaseHold.Base))
        held(drain("usage"))
        it.control.resolve(Action.LiftUsage)
        held(drain("bootstrap_incomplete", "prd"))
        it.control.resolve(Action.OverrideBootstrap)
        held(drain("epic_claim_orphaned", "188"))
        it.control.resolve(Action.ReleaseClaim(189))
        it.control.resolve(Action.ReleaseClaim(188))
        held(drain("usage", parent = 194))
        it.control.resolve(Action.LiftUsage)
        assertEquals(
            listOf("rework", "override Base", """patch 193 {"ignoreUsageCeiling":true}""", "bootstrap /repos/calendar", "release 188"),
            server.writes,
        )
        assertEquals(5, rereads)
    }

    @Test
    fun `a hold can be approved before the epic was read`() {
        server.epic = { offline() }
        test {
            held(drain("awaiting_approval", "189"))
            assertNull(it.entry?.epic)
            it.control.resolve(Action.Approve)
            assertEquals(listOf("approve 193"), server.writes)
        }
    }

    @Test
    fun `what the server says against a way out is put into words`() = test {
        held(drain("epic_base_conflict", "epic/193"))
        val said =
            listOf("busy", "not-conflicting", "other").map { code ->
                server.done = { Written.Refused(code) }
                it.control.resolve(Action.ResolveBase)
                it.failure
            }
        assertEquals(
            listOf(R.string.epic_base_resolve_busy, R.string.epic_base_resolve_not_conflicting, R.string.epic_base_resolve_failed)
                .map { id -> words(id) },
            said,
        )
        held(drain("epic_claim_orphaned", "188"))
        server.done = { Written.Refused(EpicServer.CONFLICT) }
        it.control.resolve(Action.ReleaseClaim(188))
        assertEquals(words(R.string.drain_claims_changed), it.failure)
        server.done = { Written.Refused(null) }
        it.control.resolve(Action.ReleaseClaim(188))
        assertEquals(words(R.string.drain_claims_failed), it.failure)
    }

    private val previous = Json.parseToJsonElement("""{"agentProvider":null,"effort":null,"sandboxProfile":"inherit"}""")

    @Test
    fun `a fix is applied as offered and undone exactly as the server said`() = test {
        server.blockers = { heldByCodex }
        it.control.fix()
        assertEquals(emptyList(), server.writes, "nothing was offered yet")
        it.control.readBlockers()
        it.control.picked = EpicAutoFixOption.Id.autonomous
        server.fix = { Written.Done(EpicAutoFixResult(previous, noBlockers)) }
        it.control.fix()
        assertEquals("""fix {"option":"autonomous_claude"}""", server.writes.last(), "one that isn't enabled is never sent")
        assertEquals(noBlockers, it.control.blockers)
        assertEquals(EpicAutoFix.effect(heldByCodex.options.first().changes, "calendar"), it.control.applied?.effect)
        server.fix = { Written.Offline }
        it.control.undoFix()
        assertNotNull(it.failure)
        assertNotNull(it.control.applied, "it can be tried again")
        server.fix = { Written.Done(EpicAutoFixResult(previous, heldByCodex)) }
        it.control.undoFix()
        assertEquals("""fix {"restore":$previous}""", server.writes.last())
        assertNull(it.control.applied)
        assertEquals(heldByCodex, it.control.blockers)
    }

    @Test
    fun `a fix that is no longer offered reads what is`() = test {
        server.blockers = { heldByCodex }
        it.control.readBlockers()
        server.fix = { Written.Refused(EpicServer.CONFLICT, "option unavailable") }
        server.blockers = { noBlockers }
        it.control.fix()
        assertEquals(words(R.string.epic_autofix_unavailable), it.failure)
        assertEquals(noBlockers, it.control.blockers)
        assertNull(it.control.applied)
    }

    @Test
    fun `a late read doesn't replace what a fix left`() {
        val late = CompletableDeferred<EpicAutoBlockers>()
        test {
            server.blockers = { heldByCodex }
            it.control.readBlockers()
            server.blockers = { late.await() }
            it.control.readBlockers()
            it.control.fix()
            late.complete(heldByCodex)
            assertEquals(noBlockers, it.control.blockers)
        }
    }

    @Test
    fun `a failed read of what holds it keeps what is known`() = test {
        server.blockers = { heldByCodex }
        it.control.readBlockers()
        server.blockers = { offline() }
        it.control.readBlockers()
        assertEquals(heldByCodex to true, it.control.blockers to it.control.blockersFailed)
    }
}
