package run.shepherd.android.plan

import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.prompts.steerLock
import run.shepherd.android.prompts.takesEnter
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachinePart

/** What the session list says about one session's plan and queue right now. */
data class PlanSituation(
    val session: Session,
    val gate: PlanGate? = null,
    /** Null while no review runs. */
    val reviewer: Reviewer? = null,
    /** The list is current, and the session still there and within reach. Without that nothing is sent. */
    val writable: Boolean = true,
    /** The agent waits at a question or prompt, which the Enter of a steer would answer. */
    val prompting: Boolean = false,
    /** It is known whether the agent waits at one. */
    val promptKnown: Boolean = true,
    val queue: BuildQueue? = null,
    /** Rises whenever the server says what [queue] is. */
    val queueNews: Long = 0,
    /** What is known about [queue] is current. */
    val queueKnown: Boolean = true,
) {
    val planning = session.planPhase == Session.PlanPhase.planning
    val reviewing = reviewer != null
    val edited = PlanGateChip.edited(gate)
    val steerLock: Int? = steerLock(prompting, promptKnown)

    companion object {
        /** Null when the session isn't listed. */
        fun of(feed: FeedState, id: String): PlanSituation? {
            val session = feed.session(id) ?: return null
            val herd = feed.herdOf(id)
            val machine = feed.machineOf(id)
            // Without them a plan under review looks like one nobody looked at.
            val told = machine?.current(MachinePart.PlanGates, MachinePart.PlanReviewRunning) != false
            return PlanSituation(
                session,
                herd.planGates[id],
                herd.planReviewRunning[id],
                writable = told && feed.reaches(id) && session.archivedAt == null && session.status != SessionStatus.archived,
                prompting = herd.blocks[id].takesEnter(),
                promptKnown = machine?.current(MachinePart.Blocks) != false,
                queue = herd.queues?.get(id),
                queueNews = herd.queueNews[id] ?: 0,
                queueKnown = machine?.current(MachinePart.Queues, MachinePart.AgentAlive) != false,
            )
        }
    }
}
