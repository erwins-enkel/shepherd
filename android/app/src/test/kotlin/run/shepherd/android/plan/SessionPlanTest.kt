package run.shepherd.android.plan

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PlanReviewTrigger
import run.shepherd.android.api.models.PlanSnapshot
import run.shepherd.android.api.models.Session.PlanPhase
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.words
import run.shepherd.android.plan.PlanVersion.State
import run.shepherd.android.plan.SessionPlan.Action
import run.shepherd.android.server.Written

/** The cases of `PlanModelCoreTests.swift` and `IOSPlanTests.swift`, and what binds Go to a version. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionPlanTest {
    private val approved = PlanSituation(planning(), gate())
    private val stalled = PlanSituation(planning(), STALLED)
    private val changed = words(R.string.android_plan_changed)

    private fun TestScope.desk(now: PlanSituation, loaded: Boolean = true) =
        Desk(backgroundScope, now).also {
            if (loaded) it.plan.load()
            runCurrent()
        }

    @Test
    fun `go sends the hash of the plan on the screen, once`() = runTest {
        val desk = desk(approved)
        desk.plan.askGo(desk.shown)
        assertEquals("reviewed", desk.plan.confirming)
        assertEquals(emptyList(), desk.server.calls, "asking sends nothing")
        desk.server.hold = CompletableDeferred()
        desk.plan.confirmGo()
        desk.plan.confirmGo()
        desk.plan.askGo(desk.shown)
        runCurrent()
        assertEquals(Action.Go, desk.plan.busy)
        assertNull(desk.plan.confirming)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("go reviewed"), desk.server.calls)
        assertFalse(desk.plan.offersGo(desk.now), "the list may still say planning")
        assertNull(desk.plan.notice)
    }

    @Test
    fun `go is offered again when the session returns to planning`() = runTest {
        val desk = desk(approved)
        desk.plan.askGo(desk.shown)
        desk.plan.confirmGo()
        runCurrent()
        desk.change(approved.copy(session = planning().copy(planPhase = PlanPhase.executing)))
        desk.change(approved)
        assertTrue(desk.plan.offersGo(desk.now))
    }

    @Test
    fun `a plan changed after the approval is shown and can be started`() = runTest {
        val desk = desk(approved, loaded = false)
        desk.server.file = PlanSnapshot("The edited plan", "edited", null)
        assertEquals(PlanVersion(State.Reviewed, "The reviewed plan", "reviewed"), desk.shown)
        desk.plan.load()
        assertFalse(desk.plan.canAct(desk.now, Action.Go), "not while it is being read")
        runCurrent()
        assertEquals(PlanVersion(State.ChangedAfterApproval, "The edited plan", "edited"), desk.shown)
        assertTrue(desk.plan.canAct(desk.now, Action.Review), "the list doesn't know of the edit yet")
        desk.plan.askGo(desk.shown)
        desk.plan.confirmGo()
        runCurrent()
        assertEquals(listOf("go edited"), desk.server.calls)
    }

    @Test
    fun `a plan that changes while go is being confirmed starts nothing`() = runTest {
        val desk = desk(approved)
        desk.plan.askGo(desk.shown)
        desk.server.file = PlanSnapshot("The edited plan", "edited", null)
        desk.now = approved.copy(gate = gate(live = "edited"))
        desk.plan.load()
        desk.plan.confirmGo()
        assertEquals("reviewed", desk.plan.confirming, "still being read")
        runCurrent()
        assertNull(desk.plan.confirming)
        assertEquals(changed, desk.plan.notice)
        runCurrent()
        assertEquals("edited", desk.shown.hash)
        assertEquals(emptyList(), desk.server.calls)
    }

    @Test
    fun `a new verdict between asking and confirming starts nothing`() = runTest {
        val desk = desk(approved)
        desk.plan.askGo(desk.shown)
        desk.now = approved.copy(gate = gate().copy(planHash = "second", plan = "The second plan"))
        desk.plan.confirmGo()
        runCurrent()
        assertEquals(changed, desk.plan.notice)
        assertEquals(emptyList(), desk.server.calls)
    }

    @Test
    fun `a revoked approval closes the confirmation`() = runTest {
        val desk = desk(approved)
        for (next in listOf(approved.copy(gate = gate().copy(approved = false)), approved.copy(writable = false))) {
            desk.change(approved)
            desk.plan.askGo(desk.shown)
            assertNotNull(desk.plan.confirming)
            desk.change(next)
            assertNull(desk.plan.confirming)
        }
        assertEquals(emptyList(), desk.server.calls)
    }

    @Test
    fun `the server's refusal shows the new version`() = runTest {
        val desk = desk(approved)
        desk.server.go = Written.Refused("plan_changed")
        desk.plan.askGo(desk.shown)
        desk.server.file = PlanSnapshot("The edited plan", "edited", null)
        desk.plan.confirmGo()
        runCurrent()
        assertEquals(changed, desk.plan.notice)
        assertEquals("The edited plan", desk.shown.text)
        assertTrue(desk.plan.canAct(desk.now, Action.Go))
    }

    @Test
    fun `a known edit that can't be loaded blocks go`() = runTest {
        val desk = desk(approved, loaded = false)
        desk.server.unreachable = true
        desk.plan.load()
        runCurrent()
        assertTrue(desk.plan.canAct(desk.now, Action.Go), "without a known edit the server decides")
        desk.change(approved.copy(gate = gate(live = "edited")))
        assertTrue(desk.plan.unknownEdit(desk.now))
        assertFalse(desk.plan.canAct(desk.now, Action.Go))
    }

    @Test
    fun `an unreviewed plan shows as a draft, missing or failed`() = runTest {
        val desk = desk(PlanSituation(planning()), loaded = false)
        assertEquals(State.DraftLoading, desk.shown.state)
        desk.plan.load()
        runCurrent()
        assertEquals(State.Draft, desk.shown.state)
        assertFalse(desk.plan.offersGo(desk.now))
        desk.server.file = null
        desk.plan.load()
        runCurrent()
        assertEquals(State.Missing, desk.shown.state)
        desk.server.unreachable = true
        desk.plan.load()
        runCurrent()
        assertEquals(State.DraftFailed, desk.shown.state)
    }

    @Test
    fun `the draft doesn't outlast a verdict about another text`() = runTest {
        val desk = desk(PlanSituation(planning()))
        desk.change(PlanSituation(planning(), gate().copy(planHash = "second", plan = "Second")))
        assertEquals(PlanVersion(State.Reviewed, "Second", "second"), desk.shown)
    }

    @Test
    fun `go names why nothing started`() = runTest {
        val desk = desk(approved)
        fun go(result: Written<Unit>) {
            desk.server.go = result
            desk.plan.askGo(desk.shown)
            desk.plan.confirmGo()
            runCurrent()
        }
        go(Written.Refused(null))
        assertEquals(words(R.string.planpanel_native_not_releasable), desk.plan.notice)
        go(Written.Offline)
        assertEquals(words(R.string.planpanel_native_go_failed), desk.plan.notice)
        assertEquals(0, desk.refreshes)
        go(Written.Lost)
        assertEquals(words(R.string.android_plan_unconfirmed), desk.plan.notice)
        assertEquals(1, desk.refreshes)
    }

    @Test
    fun `a withheld go has two ways out that aren't confirmed again`() = runTest {
        val desk = desk(approved)
        desk.plan.retryGo(desk.shown, skipEffortSwitch = true)
        desk.server.go = Written.Refused("busy")
        desk.plan.askGo(desk.shown)
        desk.plan.confirmGo()
        runCurrent()
        assertEquals(true, desk.plan.effortSwitch(desk.now)?.withheld)
        desk.plan.retryGo(desk.shown, skipEffortSwitch = false)
        runCurrent()
        desk.server.go = Written.Done(Unit)
        desk.plan.retryGo(desk.shown, skipEffortSwitch = true)
        runCurrent()
        assertEquals(listOf("go reviewed", "go reviewed", "go reviewed skip"), desk.server.calls)
        assertNull(desk.plan.effortSwitch(desk.now))
    }

    @Test
    fun `a started review bridges until the list shows it, for four seconds`() = runTest {
        val desk = desk(PlanSituation(planning()))
        desk.plan.review()
        runCurrent()
        assertTrue(desk.plan.inFlight(desk.now))
        assertFalse(desk.plan.canAct(desk.now, Action.Review))
        advanceTimeBy(4_001)
        assertFalse(desk.plan.inFlight(desk.now))
        desk.plan.review()
        runCurrent()
        desk.change(desk.now.copy(reviewer = Reviewer()))
        desk.change(desk.now.copy(reviewer = null))
        assertFalse(desk.plan.inFlight(desk.now), "the list took over")
    }

    @Test
    fun `every review outcome has its text, and most go after six seconds`() = runTest {
        val desk = desk(PlanSituation(planning()))
        fun review(result: Written<PlanReviewTrigger>): Any? {
            desk.server.review = result
            desk.plan.review()
            runCurrent()
            return desk.plan.notice
        }
        for ((status, text) in
            mapOf(
                PlanReviewTrigger.skipped to R.string.planpanel_review_nothing_to_review,
                PlanReviewTrigger.errorMinusWorktree to R.string.planpanel_review_failed_worktree,
                PlanReviewTrigger.errorMinusAuth to R.string.planpanel_review_failed_auth,
                PlanReviewTrigger.errorMinusSpawn to R.string.planpanel_review_failed_spawn,
                PlanReviewTrigger.unknown_default_open_api to R.string.planpanel_review_failed_spawn,
            )) assertEquals(words(text), review(Written.Done(status)))
        advanceTimeBy(5_900)
        assertNotNull(desk.plan.notice)
        advanceTimeBy(200)
        assertNull(desk.plan.notice)
        assertEquals(
            words(R.string.planpanel_review_plan_unavailable),
            review(Written.Done(PlanReviewTrigger.planMinusUnavailable)),
        )
        advanceTimeBy(10_000)
        assertNotNull(desk.plan.notice, "it tells what to wait for")
        assertEquals(words(R.string.planpanel_review_failed), review(Written.Refused(null)))
        assertEquals(words(R.string.android_plan_unconfirmed), review(Written.Lost))
    }

    @Test
    fun `a review at the cap says so until the gate moves on`() = runTest {
        val desk = desk(stalled)
        desk.server.review = Written.Done(PlanReviewTrigger.startedMinusAtMinusCap)
        desk.plan.review()
        runCurrent()
        assertTrue(desk.plan.heldAtCap)
        desk.change(stalled.copy(reviewer = Reviewer()))
        assertTrue(desk.plan.heldAtCap)
        desk.change(PlanSituation(planning(), gate(PlanDecision.changes_requested, round = 1)))
        assertFalse(desk.plan.heldAtCap)
    }

    @Test
    fun `an approved plan is reviewed again only once it was edited`() = runTest {
        val desk = desk(approved)
        desk.plan.review()
        runCurrent()
        assertEquals(emptyList(), desk.server.calls)
        desk.change(PlanSituation(planning().copy(planPhase = PlanPhase.executing), gate(live = "edited")))
        desk.plan.review()
        runCurrent()
        assertEquals(listOf("review"), desk.server.calls)
    }

    @Test
    fun `a stall is resumed or dismissed once`() = runTest {
        val desk = desk(stalled)
        desk.server.hold = CompletableDeferred()
        desk.plan.resolveStall(resume = true)
        desk.plan.resolveStall(resume = true)
        desk.plan.resolveStall(resume = false)
        runCurrent()
        assertEquals(Action.Resume, desk.plan.busy)
        desk.server.hold!!.complete(Unit)
        runCurrent()
        assertEquals(listOf("resume"), desk.server.calls)
        assertEquals(1, desk.refreshes)
        assertNull(desk.plan.notice)
    }

    @Test
    fun `a stall that isn't resolved names the reason`() = runTest {
        val desk = desk(stalled)
        fun resolve(result: Written<PlanQuotaStatus>, resume: Boolean = true): Any? {
            desk.server.stall = result
            desk.plan.resolveStall(resume)
            runCurrent()
            return desk.plan.notice
        }
        val failed = words(R.string.planpanel_quota_failed)
        assertEquals(words(R.string.planpanel_quota_unreachable), resolve(Written.Done(PlanQuotaStatus.unreachable)))
        assertEquals(words(R.string.planpanel_quota_not_stalled), resolve(Written.Done(PlanQuotaStatus.notMinusStalled)))
        assertEquals(failed, resolve(Written.Done(PlanQuotaStatus.dismissed)), "the answer to another question")
        assertEquals(failed, resolve(Written.Refused(null)))
        assertEquals(failed, resolve(Written.Offline))
        assertNull(resolve(Written.Done(PlanQuotaStatus.dismissed), resume = false))
        // That verdict is used up. The next one can be resolved again.
        desk.change(stalled.copy(gate = stalled.gate!!.copy(updatedAt = 99)))
        assertEquals(words(R.string.android_plan_unconfirmed), resolve(Written.Lost))
    }

    @Test
    fun `nothing is sent while the list is out of date`() = runTest {
        for (now in listOf(approved, stalled, stalled.copy(session = planning(SessionStatus.running)))) {
            val desk = desk(now.copy(writable = now.session.status == SessionStatus.running))
            desk.plan.askGo(desk.shown)
            desk.plan.confirmGo()
            desk.plan.resolveStall(resume = true)
            if (!desk.now.writable) desk.plan.review()
            runCurrent()
            assertEquals(emptyList(), desk.server.calls)
        }
    }
}
