package run.shepherd.android.plan

import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.SessionApi
import run.shepherd.android.server.SessionFeed

/** One session's plan and build queue, with drafts and locks. It outlives the screen, like the chat. */
class PlanWork(val plan: SessionPlan, val answers: PlanAnswers, val steer: PlanSteer, val queue: SessionQueue)

/** The plans of one server's sessions. */
class ServerPlans(
    private val api: PlanServer,
    private val sessions: SessionApi,
    private val feed: SessionFeed,
    /** On the main thread. */
    private val scope: CoroutineScope,
) {
    private val works = mutableMapOf<String, PlanWork>()

    fun of(id: String): PlanWork =
        works.getOrPut(id) {
            val current = { PlanSituation.of(feed.state.value, id) }
            val reply: suspend (String) -> SendProblem? = { sessions.reply(id, it) }
            val lock = PlanLock()
            PlanWork(
                SessionPlan(id, api, current, feed::refresh, lock, scope),
                PlanAnswers(id, api, current, feed::refresh, lock, scope),
                PlanSteer(reply, current, lock, scope),
                SessionQueue(id, api, reply, current, feed::refresh, scope),
            )
        }
}
