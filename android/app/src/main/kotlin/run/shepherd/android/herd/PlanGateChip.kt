package run.shepherd.android.herd

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import run.shepherd.android.R
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus

/** What a card says about the plan (`PlanGateChip.swift`). */
object PlanGateChip {
    private const val FINAL_ROUND_TIMEOUT_MS = 900_000L

    /** Null once the plan is being carried out: a list has no room for a chip that only opens it. */
    fun badge(session: Session, gate: PlanGate?, reviewing: Boolean): SessionBadge? {
        val phase = session.planPhase ?: return null
        val (text, tint) =
            when {
                phase == Session.PlanPhase.executing -> return null
                reviewing -> words(R.string.plangate_reviewing) to Tint.Blue
                gate?.decision == PlanDecision.changes_requested ->
                    words(R.string.plangate_changes, gate.round, gate.cap) to Tint.Amber
                gate?.approved == true -> words(R.string.plangate_ready) to Tint.Green
                gate?.decision == PlanDecision.error -> words(R.string.plangate_error) to Tint.Red
                else -> words(R.string.plangate_planning) to Tint.Muted
            }
        return SessionBadge("plan", text, tint)
    }

    /** The agent is revising its plan after a review. */
    fun rework(session: Session, gate: PlanGate?, now: Long): Boolean =
        gate != null &&
            session.planPhase == Session.PlanPhase.planning &&
            gate.decision == PlanDecision.changes_requested &&
            gate.dismissed != true &&
            !stalled(gate, now)

    private fun stalled(gate: PlanGate, now: Long): Boolean =
        gate.round >= gate.cap &&
            (gate.finalRoundPending != true || now - gate.updatedAt > FINAL_ROUND_TIMEOUT_MS)

    /** The plan asks something nobody answered. An answer is stored as "form question". */
    fun questionsUnanswered(gate: PlanGate?): Boolean {
        val answered = gate?.answeredQuestionKeys.orEmpty().toSet()
        return gate?.blocks.orEmpty().any { block ->
            val form = (block as? JsonObject)?.takeIf { it["type"].text() == "question-form" }
            val id = form?.get("id").text()
            (form?.get("questions") as? JsonArray).orEmpty().any { question ->
                val asked = (question as? JsonObject)?.get("id").text()
                id != null && asked != null && "$id $asked" !in answered
            }
        }
    }

    private fun JsonElement?.text(): String? = (this as? JsonPrimitive)?.contentOrNull
}
