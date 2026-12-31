package run.shepherd.android.plan

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.api.models.AnswerPlanQuestionsResult
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.BuildStepInput
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PlanReviewTrigger
import run.shepherd.android.api.models.PlanSnapshot
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** A server that records what was asked. While [hold] is set, no write gets an answer. */
class FakePlans : PlanServer {
    val calls = mutableListOf<String>()
    var hold: CompletableDeferred<Unit>? = null

    /** Null: nothing written yet. */
    var file: PlanSnapshot? = PlanSnapshot("The reviewed plan", "reviewed", null)
    var gates: Map<String, PlanGate> = emptyMap()
    var unreachable = false
    var go: Written<Unit> = Written.Done(Unit)
    var review: Written<PlanReviewTrigger> = Written.Done(PlanReviewTrigger.started)
    var stall: Written<PlanQuotaStatus> = Written.Done(PlanQuotaStatus.resumed)
    var answers: Written<AnswerPlanQuestionsResult> = Written.Done(AnswerPlanQuestionsResult(ok = true, delivered = true))
    var queue: (List<BuildStepInput>) -> Written<BuildQueue> = { Written.Offline }
    var steer: SendProblem? = null
    val sentAnswers = mutableListOf<List<RawAnswer>>()

    private suspend fun <T> write(call: String, result: () -> T): T {
        calls += call
        hold?.await()
        return result()
    }

    private fun <T> read(value: T): T =
        if (unreachable) throw ServerProblemException(ServerProblem.Unreachable) else value

    override suspend fun plan(id: String) = read(file)

    override suspend fun gates() = read(gates)

    override suspend fun go(id: String, hash: String, skipEffortSwitch: Boolean) =
        write("go $hash" + if (skipEffortSwitch) " skip" else "") { go }

    override suspend fun review(id: String) = write("review") { review }

    override suspend fun resolveStall(id: String, resume: Boolean) = write(if (resume) "resume" else "dismiss") { stall }

    override suspend fun answer(id: String, answers: List<RawAnswer>) =
        write("answer") { this.answers.also { sentAnswers += answers } }

    override suspend fun saveQueue(id: String, steps: List<BuildStepInput>) =
        write("save " + steps.joinToString { "${it.id}:${it.title}" }) { queue(steps) }

    override suspend fun approveQueue(id: String) = write("approve") { queue(emptyList()) }

    suspend fun reply(text: String) = write("reply $text") { steer }
}

/** One session's work against [server], with a situation the test changes. */
class Desk(scope: CoroutineScope, var now: PlanSituation, val server: FakePlans = FakePlans()) {
    var refreshes = 0
    private val lock = PlanLock()
    val plan = SessionPlan("s1", server, { now }, { refreshes++ }, lock, scope)
    val answers = PlanAnswers("s1", server, { now }, { refreshes++ }, lock, scope)
    val steer = PlanSteer(server::reply, { now }, lock, scope)
    val queue = SessionQueue("s1", server, server::reply, { now }, { refreshes++ }, scope)

    val shown
        get() = plan.version(now)

    fun change(next: PlanSituation) {
        now = next
        plan.sync()
    }
}
