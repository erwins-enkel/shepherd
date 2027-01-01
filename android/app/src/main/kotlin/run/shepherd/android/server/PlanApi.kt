package run.shepherd.android.server

import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.AnswerPlanQuestionsRequest
import run.shepherd.android.api.models.AnswerPlanQuestionsResult
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.BuildQueueWrite
import run.shepherd.android.api.models.BuildStepInput
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.PlanReviewTrigger
import run.shepherd.android.api.models.PlanSnapshot
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.api.models.ReleasePlanGateRequest

/** What the plan and build queue screens ask of the server. */
interface PlanServer {
    /** Null when no plan is written yet. @throws ServerProblemException */
    suspend fun plan(id: String): PlanSnapshot?

    /** @throws ServerProblemException */
    suspend fun gates(): Map<String, PlanGate>

    /** Starts the plan with this [hash], and no other. */
    suspend fun go(id: String, hash: String, skipEffortSwitch: Boolean): Written<Unit>

    suspend fun review(id: String): Written<PlanReviewTrigger>

    /** Resumes the planner with the findings, or only dismisses the stall. */
    suspend fun resolveStall(id: String, resume: Boolean): Written<PlanQuotaStatus>

    suspend fun answer(id: String, answers: List<RawAnswer>): Written<AnswerPlanQuestionsResult>

    suspend fun saveQueue(id: String, steps: List<BuildStepInput>): Written<BuildQueue>

    suspend fun approveQueue(id: String): Written<BuildQueue>
}

class PlanApi
internal constructor(
    private val api: DefaultApi,
    /** Built on [sendingOnce]. */
    private val once: DefaultApi,
    /** The connected machine the sessions run on, whose clients the two are; null is the server itself. */
    private val host: String? = null,
    private val onSignInExpired: () -> Unit,
) : PlanServer {
    override suspend fun plan(id: String): PlanSnapshot? = reading {
        val response = answer { api.getSessionPlan(id) }
        when {
            response.isSuccessful -> response.body() ?: throw ServerProblemException(ServerProblem.NotShepherd)
            else -> {
                val refusal = response.refusal()
                if (response.code() == 401 && refusal != null) throw SignInExpiredException()
                if (refusal?.code != "no_plan") throw ServerProblemException(ServerProblem.NotShepherd)
                null
            }
        }
    }

    override suspend fun gates(): Map<String, PlanGate> = reading { read { api.listPlanGates(host) } }

    override suspend fun go(id: String, hash: String, skipEffortSwitch: Boolean) =
        writing({ once.releasePlanGate(id, ReleasePlanGateRequest(skipEffortSwitch, hash)) }) { it.ok }.map {}

    override suspend fun review(id: String) = writing({ once.reviewPlan(id) }) { it.ok }.map { it.status }

    override suspend fun resolveStall(id: String, resume: Boolean) =
        writing({ if (resume) once.resumePlanQuota(id) else once.dismissPlanQuota(id) }) { it.ok }.map { it.status }

    override suspend fun answer(id: String, answers: List<RawAnswer>) =
        writing({ once.answerPlanQuestions(id, AnswerPlanQuestionsRequest(answers)) }) { it.ok }

    override suspend fun saveQueue(id: String, steps: List<BuildStepInput>) =
        writing({ once.putBuildQueue(id, BuildQueueWrite(steps)) }) { it.sessionId == id }

    override suspend fun approveQueue(id: String) = writing({ once.approveBuildQueue(id) }) { it.sessionId == id }

    private suspend fun <T> reading(request: suspend () -> T): T =
        try {
            request()
        } catch (_: SignInExpiredException) {
            onSignInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    private suspend fun <T> writing(request: suspend () -> Response<T>, valid: (T) -> Boolean): Written<T> =
        written(onSignInExpired, request, passedOn { null }, valid)
}
