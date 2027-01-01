package run.shepherd.android.plan

import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.SessionApi
import run.shepherd.android.server.SessionFeed

/** One session's plan and build queue, with drafts and locks. It outlives the screen, like the chat. */
class PlanWork(val plan: SessionPlan, val answers: PlanAnswers, val steer: PlanSteer, val queue: SessionQueue)

/** The plans of one server's sessions and of those of its machines. */
class ServerPlans(
    /** For the sessions of a connected machine; null is the server itself. */
    private val api: (host: String?) -> PlanServer,
    private val sessions: (host: String?) -> SessionApi,
    private val feed: SessionFeed,
    /** On the main thread. */
    private val scope: CoroutineScope,
) {
    private val works = mutableMapOf<Pair<String, String?>, PlanWork>()

    fun of(id: String, host: String?): PlanWork =
        works.getOrPut(id to host) {
            val api = api(host)
            val current = { PlanSituation.of(feed.state.value, id)?.takeIf { it.session.host?.instanceId == host } }
            val reply: suspend (String) -> SendProblem? = { sessions(host).reply(id, it) }
            val lock = PlanLock()
            PlanWork(
                SessionPlan(id, api, current, feed::refresh, lock, scope),
                PlanAnswers(id, api, current, feed::refresh, lock, scope),
                PlanSteer(reply, current, lock, scope),
                SessionQueue(id, api, reply, current, feed::refresh, scope),
            )
        }
}
