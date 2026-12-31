package run.shepherd.android.plan

import kotlinx.serialization.json.JsonElement
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.BuildStep
import run.shepherd.android.api.models.BuildStepStatus
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.session

val FORM_ID = "pq1-" + "a".repeat(60)

fun json(text: String): JsonElement = ShepherdJson.parseToJsonElement(text)

/** Asks for one of two, any of two and a free text. */
fun formJson(id: String = FORM_ID) =
    json(
        """{"type":"question-form","id":"$id","questions":[
            {"id":"scope","prompt":"Where?","kind":"single","options":["Detail and list","Detail only"]},
            {"id":"checks","prompt":"Which checks?","kind":"multi","options":["TalkBack","Font scale"]},
            {"id":"note","prompt":"Anything else?","kind":"freeform"}]}"""
    )

val FORM_KEYS = listOf("scope", "checks", "note").map { "$FORM_ID $it" }

fun planning(status: SessionStatus = SessionStatus.done) = session(status = status).copy(planPhase = Session.PlanPhase.planning)

fun gate(
    decision: PlanDecision = PlanDecision.approved,
    round: Long = 1,
    approved: Boolean = decision == PlanDecision.approved,
    live: String? = null,
    blocks: List<JsonElement>? = null,
    findings: List<String> = emptyList(),
) =
    PlanGate(
        sessionId = "s1",
        planHash = "reviewed",
        decision = decision,
        summary = "",
        body = "",
        findings = findings,
        round = round,
        cap = 3,
        approved = approved,
        plan = "The reviewed plan",
        updatedAt = 0,
        livePlanHash = live,
        blocks = blocks,
    )

val STALLED = gate(PlanDecision.changes_requested, round = 3, findings = listOf("Name the rollback"))

fun queue(vararg status: BuildStepStatus = arrayOf(BuildStepStatus.pending, BuildStepStatus.pending), approved: Boolean = false) =
    BuildQueue("s1", status.mapIndexed { i, it -> BuildStep("step$i", "Step $i", "Detail $i", it, i.toLong()) }, approved)
