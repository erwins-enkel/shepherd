package run.shepherd.android.herd

import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionActivitySignal

/** Everything one server says about its sessions. The maps and sets are keyed by session id. */
data class HerdData(
    /** In the server's order, which every group keeps. */
    val sessions: List<Session> = emptyList(),
    val git: Map<String, GitState> = emptyMap(),
    val activity: Map<String, SessionActivitySignal> = emptyMap(),
    val verdicts: Map<String, ReviewVerdict> = emptyMap(),
    val criticRunning: Set<String> = emptySet(),
    val workingBlocked: Map<String, Boolean> = emptyMap(),
    val blocks: Map<String, BlockReason> = emptyMap(),
    val planGates: Map<String, PlanGate> = emptyMap(),
    val planReviewRunning: Set<String> = emptySet(),
    val recaps: Map<String, Recap> = emptyMap(),
) {
    /** A critic or a plan review is in flight. */
    fun inReview(id: String): Boolean = id in criticRunning || id in planReviewRunning

    fun stage(session: Session, now: Long): HerdStage =
        HerdClassifier.stageOf(
            session,
            git[session.id],
            HerdContext(
                workingBlocked = workingBlocked,
                reviewing = inReview(session.id),
                verdict = verdicts[session.id],
                planRework = PlanGateChip.rework(session, planGates[session.id], now),
                now = now,
            ),
        )
}
