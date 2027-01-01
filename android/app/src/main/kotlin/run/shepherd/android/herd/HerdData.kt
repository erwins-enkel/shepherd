package run.shepherd.android.herd

import kotlinx.serialization.Serializable
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.ReviewFeedbackPending
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionActivitySignal
import run.shepherd.android.epics.EpicKey

/** Who reviews a plan right now. All of it is null when the server doesn't know. */
@Serializable
data class Reviewer(val provider: AgentProvider? = null, val model: String? = null, val effort: String? = null)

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
    val planReviewRunning: Map<String, Reviewer> = emptyMap(),
    val recaps: Map<String, Recap> = emptyMap(),
    /** Null until they were read once. */
    val queues: Map<String, BuildQueue>? = null,
    /** How often each queue was heard of. A queue that changed back is equal, but not the same news. */
    val queueNews: Map<String, Long> = emptyMap(),
    /** Review comments the agent doesn't have yet. Null until they were read once, like the three below. */
    val reviewComments: Map<String, ReviewFeedbackPending>? = null,
    /** What the server's own merging does, by the path of the repository. */
    val autoMerge: Map<String, AutoMergeStatus>? = null,
    /** Whether the session's agent process runs. */
    val agentAlive: Map<String, Boolean>? = null,
    /** The manual steps that are still owed after a merge. */
    val owedSteps: Map<String, PostMergeSteps>? = null,
    /** What starts tasks on its own, by the path of the repository. Null until it was read once. */
    val drain: Map<String, DrainStatus>? = null,
    /** The epics to land and the finished ones to acknowledge, the newest first. Null until they were read once. */
    val completedEpics: List<CompletedEpic>? = null,
    /** What the server last announced of each epic. It is only news: what is known of an epic is in the directory. */
    val announcedEpics: Map<EpicKey, Epic> = emptyMap(),
) {
    /** Every queue as it was just read. */
    fun withQueues(all: Map<String, BuildQueue>): HerdData =
        copy(queues = all, queueNews = (queueNews.keys + all.keys).associateWith { (queueNews[it] ?: 0) + 1 })

    /** One queue as it was just announced. */
    fun withQueue(id: String, queue: BuildQueue): HerdData =
        copy(queues = queues.orEmpty() + (id to queue), queueNews = queueNews + (id to (queueNews[id] ?: 0) + 1))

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
