package run.shepherd.android.plan

import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.prompts.PromptCard
import run.shepherd.android.prompts.requests
import run.shepherd.android.server.FeedState

/** What the session list says about one session's plan and queue right now. */
data class PlanSituation(
    val session: Session,
    val gate: PlanGate? = null,
    /** Null while no review runs. */
    val reviewer: Reviewer? = null,
    /** The list is current and the session still there. Without that nothing is sent. */
    val writable: Boolean = true,
    /** The agent waits at a question or prompt, which the Enter of a steer would answer. */
    val prompting: Boolean = false,
    val queue: BuildQueue? = null,
    /** Rises whenever the server says what [queue] is. */
    val queueNews: Long = 0,
) {
    val planning = session.planPhase == Session.PlanPhase.planning
    val reviewing = reviewer != null
    val edited = PlanGateChip.edited(gate)

    companion object {
        /** Null when the session isn't listed. */
        fun of(feed: FeedState, id: String): PlanSituation? {
            val herd = feed.herd
            val session = herd.sessions.firstOrNull { it.id == id } ?: return null
            val block = herd.blocks[id]
            return PlanSituation(
                session,
                herd.planGates[id],
                herd.planReviewRunning[id],
                writable = feed.live && session.archivedAt == null && session.status != SessionStatus.archived,
                prompting = block.requests().isNotEmpty() || PromptCard.of(block)?.takesKeys == true,
                herd.queues?.get(id),
                herd.queueNews[id] ?: 0,
            )
        }
    }
}
