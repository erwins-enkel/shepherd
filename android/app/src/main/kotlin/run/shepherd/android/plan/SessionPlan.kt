package run.shepherd.android.plan

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PlanReviewTrigger
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.herd.ReviewBlock
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** The plan on the screen. Go starts exactly the one with this [hash]. */
data class PlanVersion(val state: State, val text: String = "", val hash: String? = null) {
    enum class State {
        /** What the reviewer read. */
        Reviewed,

        /** The plan file as it is now, changed since the approval. */
        ChangedAfterApproval,

        /** The plan file, which nobody reviewed yet. */
        Draft,
        DraftLoading,
        DraftFailed,
        Missing,
    }
}

/**
 * One session's plan and what the operator does with it (`PlanTabState.swift`). It outlives the screen.
 * Used on the main thread, so a second tap comes too late.
 */
class SessionPlan(
    private val id: String,
    private val server: PlanServer,
    private val current: () -> PlanSituation?,
    /** Reads the session list again. */
    private val refresh: () -> Unit,
    private val lock: PlanLock,
    private val scope: CoroutineScope,
) {
    enum class Action { Go, Review, Resume, Dismiss }

    private sealed interface Live {
        data object Unread : Live

        data object Missing : Live

        data object Failed : Live

        /** [gate] is the hash of the reviewed plan at that time: a later verdict makes this one old. */
        data class Read(val text: String, val hash: String, val gate: String?) : Live
    }

    private var live by mutableStateOf<Live>(Live.Unread)

    /** The plan file is being read. */
    var loading by mutableStateOf(false)
        private set

    /** What is being sent. */
    var busy by mutableStateOf<Action?>(null)
        private set

    /** The hash the operator is asked to confirm. */
    var confirming by mutableStateOf<String?>(null)
        private set

    /** What came of the last action. */
    var notice by mutableStateOf<Words?>(null)
        private set

    /** The running review is the last one whose findings would not reach the agent. */
    var heldAtCap by mutableStateOf(false)
        private set

    /** Why the server just withheld Go. */
    private var refusal by mutableStateOf<String?>(null)

    private var reading: Job? = null
    private var bridge: Job? = null
    private var expiry: Job? = null

    /** What to show in this situation. */
    fun version(now: PlanSituation): PlanVersion {
        val gate = now.gate
        val read = (live as? Live.Read)?.takeIf { now.planning && it.gate == gate?.planHash }
        return when {
            gate == null && read != null -> PlanVersion(PlanVersion.State.Draft, read.text, read.hash)
            gate == null && now.planning && live == Live.Failed -> PlanVersion(PlanVersion.State.DraftFailed)
            gate == null && now.planning && live != Live.Missing -> PlanVersion(PlanVersion.State.DraftLoading)
            gate == null -> PlanVersion(PlanVersion.State.Missing)
            gate.approved && read != null && read.hash != gate.planHash ->
                PlanVersion(PlanVersion.State.ChangedAfterApproval, read.text, read.hash)
            else -> PlanVersion(PlanVersion.State.Reviewed, gate.plan, gate.planHash)
        }
    }

    /** The plan is known to have changed since the approval, and what it says now isn't known. */
    fun unknownEdit(now: PlanSituation): Boolean = now.edited && now.planning && !loading && live == Live.Failed

    /** Reads the plan file. Call it when the plan appears and whenever its gate changes. */
    fun load() {
        reading?.cancel()
        val now = current()
        if (now == null || !now.planning || now.gate?.approved == false) {
            loading = false
            return
        }
        loading = true
        reading = scope.launch {
            val read =
                try {
                    server.plan(id)?.let { Live.Read(it.plan, it.planHash, now.gate?.planHash) } ?: Live.Missing
                } catch (_: ServerProblemException) {
                    Live.Failed
                }
            live = read
            loading = false
            sync()
        }
    }

    fun inFlight(now: PlanSituation): Boolean = busy != null || lock.awaitingReview || now.reviewing

    /** Go is offered. */
    fun offersGo(now: PlanSituation): Boolean =
        PlanGateChip.canRelease(now.session, now.gate) && lock.spent != now.gate

    private fun canGo(now: PlanSituation) =
        offersGo(now) && now.writable && !lock.holds(now) && !loading && !unknownEdit(now)

    /** The actions can be tapped. */
    fun canAct(now: PlanSituation, action: Action): Boolean =
        when (action) {
            Action.Go -> canGo(now)
            Action.Review ->
                now.writable &&
                    !lock.holds(now) &&
                    PlanGateChip.offersReview(now.session, now.gate) &&
                    reviewBlock(now) == null
            Action.Resume,
            Action.Dismiss ->
                now.writable && !lock.holds(now) && PlanGateChip.canResolveStall(now.session, now.gate, now.reviewing)
        }

    /** The list learns of an edit only when the agent settles. The plan on the screen may know it before. */
    fun reviewBlock(now: PlanSituation): ReviewBlock? =
        PlanGateChip.reviewBlock(now.session, now.gate, now.reviewing).takeUnless {
            it == ReviewBlock.Approved && version(now).state == PlanVersion.State.ChangedAfterApproval
        }

    fun effortSwitch(now: PlanSituation): EffortSwitch? = EffortSwitch.of(now.session, now.gate, refusal)

    /** Asks to confirm Go for the version that is on the screen. */
    fun askGo(shown: PlanVersion) {
        val now = current() ?: return
        if (canGo(now)) confirming = shown.hash
    }

    fun cancelGo() {
        confirming = null
    }

    fun confirmGo() {
        val hash = confirming ?: return
        // The plan is being read again, which decides whether this is still the one.
        if (loading) return
        confirming = null
        go(hash, skipEffortSwitch = false)
    }

    /** Go was confirmed before it was withheld, so this one isn't asked again. */
    fun retryGo(shown: PlanVersion, skipEffortSwitch: Boolean) {
        val now = current() ?: return
        if (effortSwitch(now)?.withheld == true) shown.hash?.let { go(it, skipEffortSwitch) }
    }

    private fun go(hash: String, skipEffortSwitch: Boolean) {
        val now = current() ?: return
        if (version(now).hash != hash) return changed()
        if (!canGo(now)) return say(words(R.string.planpanel_native_not_releasable))
        refusal = null
        act(Action.Go, { server.go(id, hash, skipEffortSwitch) }, R.string.planpanel_native_go_failed) { result ->
            when (result) {
                is Written.Done -> lock.spent = now.gate
                is Written.Refused ->
                    when (result.code) {
                        "plan_changed" -> changed()
                        "busy",
                        "unconfirmed" -> refusal = result.code
                        else -> say(result.notPassedOn ?: words(R.string.planpanel_native_not_releasable))
                    }
                else -> {}
            }
        }
    }

    /** What the operator confirmed is no longer the plan. Shows the one it is now. */
    private fun changed() {
        confirming = null
        say(words(R.string.android_plan_changed))
        load()
    }

    fun review() {
        val now = current() ?: return
        if (!canAct(now, Action.Review)) return
        heldAtCap = false
        act(Action.Review, { server.review(id) }, R.string.planpanel_review_failed) { result ->
            when (result) {
                is Written.Done -> reviewed(result.value)
                is Written.Refused ->
                    say(result.notPassedOn ?: words(R.string.planpanel_review_failed), brief = result.notPassedOn == null)
                else -> {}
            }
        }
    }

    private fun reviewed(status: PlanReviewTrigger) {
        val text =
            when (status) {
                PlanReviewTrigger.started,
                PlanReviewTrigger.startedMinusAtMinusCap -> {
                    heldAtCap = status == PlanReviewTrigger.startedMinusAtMinusCap
                    if (current()?.reviewing != true) await()
                    return
                }
                PlanReviewTrigger.planMinusUnavailable ->
                    return say(words(R.string.planpanel_review_plan_unavailable))
                PlanReviewTrigger.skipped -> R.string.planpanel_review_nothing_to_review
                PlanReviewTrigger.errorMinusWorktree -> R.string.planpanel_review_failed_worktree
                PlanReviewTrigger.errorMinusAuth -> R.string.planpanel_review_failed_auth
                PlanReviewTrigger.errorMinusSpawn,
                PlanReviewTrigger.unknown_default_open_api -> R.string.planpanel_review_failed_spawn
            }
        say(words(text), brief = true)
    }

    fun resolveStall(resume: Boolean) {
        val action = if (resume) Action.Resume else Action.Dismiss
        val now = current() ?: return
        if (!canAct(now, action)) return
        act(action, { server.resolveStall(id, resume) }, R.string.planpanel_quota_failed) { result ->
            val status = (result as? Written.Done)?.value
            when {
                status == (if (resume) PlanQuotaStatus.resumed else PlanQuotaStatus.dismissed) -> {
                    lock.spent = now.gate
                    refresh()
                }
                result is Written.Offline || result is Written.Lost -> {}
                result is Written.Refused && result.notPassedOn != null -> say(result.notPassedOn)
                status == PlanQuotaStatus.unreachable -> say(words(R.string.planpanel_quota_unreachable))
                status == PlanQuotaStatus.notMinusStalled -> say(words(R.string.planpanel_quota_not_stalled))
                else -> say(words(R.string.planpanel_quota_failed))
            }
        }
    }

    /** Sends once. That the request never left or got no answer is said here. */
    private fun <T> act(action: Action, send: suspend () -> Written<T>, failed: Int, done: (Written<T>) -> Unit) {
        busy = action
        lock.sending = true
        say(null)
        scope.launch {
            val result = send()
            busy = null
            lock.sending = false
            when (result) {
                Written.Offline -> say(words(failed))
                Written.Lost -> {
                    say(words(R.string.android_plan_unconfirmed))
                    refresh()
                }
                else -> {}
            }
            done(result)
            sync()
        }
    }

    fun dismissNotice() = say(null)

    /** Call it whenever the situation changed. */
    fun sync() {
        val now = current() ?: return
        if (now.reviewing) {
            bridge?.cancel()
            lock.awaitingReview = false
            say(null)
        }
        val gate = now.gate
        if (gate?.approved != false || gate.round < gate.cap) heldAtCap = false
        if (!now.planning) lock.spent = null
        val asked = confirming ?: return
        if (version(now).hash != asked) changed() else if (!loading && !canGo(now)) confirming = null
    }

    /** The list needs a moment to show a review that just started. */
    private fun await() {
        bridge?.cancel()
        lock.awaitingReview = true
        bridge = scope.launch {
            delay(4.seconds)
            lock.awaitingReview = false
        }
    }

    private fun say(text: Words?, brief: Boolean = false) {
        expiry?.cancel()
        notice = text
        if (brief)
            expiry = scope.launch {
                delay(6.seconds)
                notice = null
            }
    }
}
