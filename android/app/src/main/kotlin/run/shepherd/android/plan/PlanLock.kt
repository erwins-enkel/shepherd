package run.shepherd.android.plan

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import run.shepherd.android.api.models.PlanGate

/**
 * What one session's plan, answers and steer keep from each other: all of them end up as a message to the
 * same agent, and one that overtakes another would contradict or repeat it.
 */
class PlanLock {
    /** One of them is being sent. */
    var sending by mutableStateOf(false)

    /** A started review that the session list doesn't show yet. */
    var awaitingReview by mutableStateOf(false)

    /** The verdict that Go, Resume or Dismiss already used, until the list shows what came of it. */
    var spent by mutableStateOf<PlanGate?>(null)

    /** Nothing may be sent about this plan now. */
    fun holds(now: PlanSituation): Boolean =
        sending || awaitingReview || now.reviewing || (spent != null && spent == now.gate)
}
