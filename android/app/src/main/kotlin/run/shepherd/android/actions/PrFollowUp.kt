package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.PrReviewTrigger
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.merge.ManualSteps
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.NextAction
import run.shepherd.android.merge.NextStep
import run.shepherd.android.merge.ReviewComments
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.HEAD_MOVED
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.Written

/** What brings one session's pull request closer to its merge, and what is left after it. Used on the main thread. */
class PrFollowUp(
    private val id: String,
    private val server: ActionServer,
    /** Types into the agent's prompt. The server may start a stopped Codex agent or a usage-paused session for it. */
    private val steer: suspend (text: String) -> SendProblem?,
    private val lane: ActionLane,
    private val current: () -> PrSituation?,
) {
    /** For a moment after a step was sent, so that it isn't sent twice. */
    var stepSent by mutableStateOf(false)
        private set

    /** Comments the operator left out. New ones are in until then. */
    private var leftOut by mutableStateOf<Set<String>>(emptySet())

    private fun writable(): PrSituation? = current()?.takeIf { it.writable && !lane.busy }

    /** The next step as it stands, with every lock that the card names. */
    fun nextStep(at: PrSituation, autopilot: Boolean): NextStep? {
        val git = at.git ?: return null
        val step = MergeRowRules.nextStep(at.kind(git), autopilot, at.reviewing, at.agentLive)
        if (step.mode != NextStep.Mode.Button || MergeRowRules.steer(step.action, git, at.base) == null) return step
        val lock =
            at.steerLock
                // A running critic locks it, so it must be known that none runs.
                ?: R.string.native_merge_load_failed.takeIf { step.action == NextAction.FixCi && !at.reviewKnown }
        return if (lock == null) step else step.copy(mode = NextStep.Mode.Locked, reason = words(lock))
    }

    /** Asks the agent to do the next step. */
    fun sendStep(autopilot: Boolean) {
        val at = writable() ?: return
        val step = nextStep(at, autopilot) ?: return
        if (step.mode != NextStep.Mode.Button || stepSent) return
        val text = at.git?.let { MergeRowRules.steer(step.action, it, at.base) } ?: return
        lane.run {
            val problem = steer(text)
            if (problem != null) return@run tell(problem)
            stepSent = true
            lane.scope.launch {
                delay(SENT_MS)
                stepSent = false
            }
        }
    }

    private fun tell(problem: SendProblem) {
        when {
            problem.mayHaveArrived ->
                lane.warn(
                    words(
                        if (problem == SendProblem.NotSubmitted) R.string.android_chat_not_submitted
                        else R.string.android_chat_unconfirmed
                    )
                )
            problem is SendProblem.Machine -> lane.fail(problem.why.words(problem.machine))
            problem is SendProblem.Refused -> lane.fail(words(R.string.native_actions_failed, problem.reason))
            problem == SendProblem.Server(ServerProblem.Unreachable) ->
                lane.fail(words(R.string.native_actions_failed, words(R.string.native_error_offline)))
            else -> lane.fail(words(R.string.android_merge_step_not_sent))
        }
    }

    /** A critic's review of the current head. The running review shows by itself. */
    fun review() = send({ server.review(id) }, R.string.gitrail_review_failed) { started ->
        when (started) {
            PrReviewTrigger.started -> Unit
            PrReviewTrigger.skipped -> lane.warn(words(R.string.gitrail_review_skipped))
            else -> lane.fail(words(R.string.gitrail_review_failed))
        }
    }

    fun openComments() {
        if (lane.busy) return
        leftOut = emptySet()
        lane.open(ActionSheet.Comments)
    }

    fun isIncluded(comment: String): Boolean = comment !in leftOut

    fun include(comment: String, on: Boolean) {
        if (!lane.busy) leftOut = if (on) leftOut - comment else leftOut + comment
    }

    val included: List<String>
        get() = current()?.comments.orEmpty().map { it.id }.filter(::isIncluded)

    /** The comments go once the server says so, not before. */
    fun sendComments() = comments({ server.sendComments(id, it) }) { ReviewComments.refused(it.code) }

    fun dismissComments() = comments({ server.dismissComments(id, it) }) { words(R.string.reviewfeedback_failed) }

    private fun comments(request: suspend (List<String>) -> Written<Unit>, refused: (Written.Refused) -> Words) {
        if (writable() == null) return
        val batches = included.chunked(ReviewComments.BATCH)
        if (batches.isEmpty()) return
        lane.run {
            for (batch in batches) lane.take(request(batch), refused = refused) ?: return@run
        }
    }

    /** Signs off the files that were shown, for the head they belong to. The current head may have others. */
    fun signOff(head: String) =
        send(
            { server.signOff(id, head) },
            {
                if (it.code == HEAD_MOVED) words(R.string.automergebanner_protected_paths_moved)
                else words(R.string.automergebanner_protected_paths_failed, it.reason)
            },
        ) {}

    /** The operator takes on the steps that are due before the merge. */
    fun acknowledgeSteps() {
        if (writable()?.let { ManualSteps.due(it.session).isEmpty() } != false) return
        send({ server.acknowledgeSteps(id) }, R.string.unitrow_ack_manual_steps_failed) {}
    }

    /** One step that is owed after the merge. */
    fun tick(step: String, done: Boolean) =
        send({ server.tickStep(id, step, done) }, R.string.native_merge_action_failed) { lane.refresh() }

    fun hideArtifacts() = send({ server.hideArtifacts(id) }, R.string.artifactrow_hide_failed) {
        lane.done(words(R.string.artifactrow_hidden_toast))
    }

    private fun <T> send(request: suspend () -> Written<T>, failed: Int, done: (T) -> Unit) =
        send(request, { words(failed) }, done)

    private fun <T> send(request: suspend () -> Written<T>, refused: (Written.Refused) -> Words, done: (T) -> Unit) {
        if (writable() == null) return
        lane.run { lane.take(request(), refused = refused)?.let(done) }
    }

    private companion object {
        /** As on the iPhone. */
        const val SENT_MS = 2_500L
    }
}
