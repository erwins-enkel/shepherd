package run.shepherd.android.server

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.PrMerge
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.actions.Switch
import run.shepherd.android.actions.openPr
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.session
import run.shepherd.android.herd.verdict
import run.shepherd.android.machines.mac
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.plan.PlanSituation
import run.shepherd.android.plan.QueueRules
import run.shepherd.android.plan.gate
import run.shepherd.android.plan.planning
import run.shepherd.android.plan.queue
import run.shepherd.android.prompts.ask

/** What may be done to a session of a connected machine, and when nothing is known well enough for it. */
class MachineSituationsTest {
    private val far = planning(SessionStatus.running).copy(host = mac)
    private val herd =
        HerdData(
            sessions = listOf(far),
            git = mapOf("s1" to openPr()),
            planGates = mapOf("s1" to gate()),
            queues = mapOf("s1" to queue()),
        )

    private fun feed(
        session: Session = far,
        seen: Set<MachinePart> = MachinePart.entries.toSet(),
        unread: Set<MachinePart> = emptySet(),
        connected: Boolean = true,
        live: Boolean = true,
    ): FeedState {
        val state = if (connected) SessionConnection.State.connected else SessionConnection.State.disconnected
        val machine = MachineHerd(mac, SessionConnection(state, NOW), herd.copy(sessions = listOf(session)), unread, seen)
        return FeedState(HerdData(listOf(session("own"))), mapOf("mac" to machine), loaded = true, live = live)
    }

    private fun action(feed: FeedState) = assertNotNull(ActionSituation.of(feed, "s1", NOW))

    private fun pr(feed: FeedState) = assertNotNull(PrSituation.of(feed, "s1", NOW))

    private fun plan(feed: FeedState) = assertNotNull(PlanSituation.of(feed, "s1"))

    @Test
    fun `a session on a machine in reach can be handled like one of the server`() {
        val offered = ActionRules.offered(action(feed()))
        assertTrue(offered.containsAll(listOf(SessionAction.Stop, SessionAction.Rename, SessionAction.End)), "$offered")
        val pr = pr(feed())
        assertTrue(pr.writable && pr.complete && pr.reviewKnown)
        assertEquals(42, pr.git?.number)
        assertNull(pr.signOff)
        assertNull(pr.owed)
        assertTrue(plan(feed()).writable)
        assertEquals("reviewed", plan(feed()).gate?.planHash)
        assertNotNull(plan(feed()).queue)
    }

    @Test
    fun `its pull request is merged without being marked ready, but not after a critic that failed`() {
        assertFalse(far.readyToMerge)
        assertEquals(MergeKind.Ready, pr(feed()).let { it.kind(it.git!!) })
        val failed = verdict(ReviewDecision.error).copy(headSha = openPr().headSha!!)
        val feed = feed().let { it.copy(machines = it.machines.mapValues { (_, m) -> m.copy(herd = m.herd.copy(verdicts = mapOf("s1" to failed))) }) }
        assertNull(pr(feed).criticOn, "this server doesn't have its rules")
        assertEquals(MergeKind.ReviewFailed, pr(feed).let { it.kind(it.git!!) })
    }

    @Test
    fun `nothing can be sent to a machine out of reach, or through a server that is`() {
        for (feed in listOf(feed(connected = false), feed(live = false))) {
            assertFalse(action(feed).live)
            assertTrue(ActionRules.quick(action(feed)).isEmpty())
            assertFalse(pr(feed).writable)
            assertFalse(plan(feed).writable)
            assertEquals(42, pr(feed).git?.number, "it stays readable")
        }
    }

    @Test
    fun `a review nobody read about isn't one that doesn't run`() {
        for (part in listOf(MachinePart.Verdicts, MachinePart.CriticRunning)) {
            for (feed in listOf(feed(seen = MachinePart.entries.toSet() - part), feed(unread = setOf(part)))) {
                assertFalse(pr(feed).reviewKnown, "$part")
                assertFalse(pr(feed).complete, "$part")
            }
        }
        assertFalse(pr(feed(unread = setOf(MachinePart.ReviewComments))).complete)
        assertTrue(pr(feed(unread = setOf(MachinePart.ReviewComments))).reviewKnown)
    }

    @Test
    fun `nothing is typed for the operator before it is known whether the agent waits for an answer`() {
        val waiting = R.string.android_plan_steer_waiting
        assertNull(pr(feed()).steerLock)
        assertNull(plan(feed()).steerLock)
        for (feed in listOf(feed(seen = MachinePart.entries.toSet() - MachinePart.Blocks), feed(unread = setOf(MachinePart.Blocks)))) {
            assertEquals(R.string.android_steer_prompt_unknown, pr(feed).steerLock)
            assertEquals(R.string.android_steer_prompt_unknown, plan(feed).steerLock)
            assertTrue(pr(feed).writable && plan(feed).writable, "the rest isn't typed")
        }
        // What was last read still counts.
        val asked = mapOf("s1" to BlockReason(BlockReason.Shape.yesMinusNo, emptyList(), emptyList(), ask = ask()))
        for (unread in listOf(emptySet(), setOf(MachinePart.Blocks))) {
            val feed = feed(unread = unread).let { it.copy(machines = it.machines.mapValues { (_, m) -> m.copy(herd = m.herd.copy(blocks = asked)) }) }
            assertEquals(waiting, pr(feed).steerLock)
            assertEquals(waiting, plan(feed).steerLock)
        }
    }

    @Test
    fun `a plan isn't decided on before its review and verdict were read`() {
        for (part in listOf(MachinePart.PlanGates, MachinePart.PlanReviewRunning))
            assertFalse(plan(feed(seen = MachinePart.entries.toSet() - part)).writable, "$part")
        assertTrue(plan(feed(unread = setOf(MachinePart.Queues))).writable)
        assertFalse(plan(feed(unread = setOf(MachinePart.Queues))).queueKnown)
    }

    @Test
    fun `a machine's default isn't guessed`() {
        assertEquals(Switch(null, inherited = true, untold = true), ActionRules.autopilot(action(feed()), null))
        assertTrue(assertNotNull(ActionRules.autopilot(action(feed()), null)).settable)
        val own = far.copy(autopilotEnabled = false)
        assertEquals(Switch(false, inherited = false), ActionRules.autopilot(action(feed(own)), null))
    }
}
