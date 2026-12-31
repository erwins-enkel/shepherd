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

/** Why a plan review that is offered can't start. */
enum class ReviewBlock { Reviewing, Approved }

/** What a session's plan gate allows and how it is named (`PlanGateChip.swift`). */
object PlanGateChip {
    private const val FINAL_ROUND_TIMEOUT_MS = 900_000L

    sealed interface Chip {
        data object View : Chip

        data object Edited : Chip

        data object Reviewing : Chip

        data class Changes(val round: Long, val cap: Long) : Chip

        data object Ready : Chip

        data object Error : Chip

        data object Planning : Chip
    }

    /** Null for a session without a plan gate, or one that is carrying out a plan nobody reviewed. */
    fun chip(session: Session, gate: PlanGate?, reviewing: Boolean): Chip? {
        val phase = session.planPhase ?: return null
        return when {
            phase == Session.PlanPhase.executing -> gate?.let { if (edited(it)) Chip.Edited else Chip.View }
            reviewing -> Chip.Reviewing
            gate?.decision == PlanDecision.changes_requested -> Chip.Changes(gate.round, gate.cap)
            gate?.approved == true -> Chip.Ready
            gate?.decision == PlanDecision.error -> Chip.Error
            else -> Chip.Planning
        }
    }

    fun label(chip: Chip): SessionBadge {
        val (text, tint) =
            when (chip) {
                Chip.View -> words(R.string.plangate_view) to Tint.Muted
                Chip.Edited -> words(R.string.plangate_edited) to Tint.Amber
                Chip.Reviewing -> words(R.string.plangate_reviewing) to Tint.Blue
                is Chip.Changes -> words(R.string.plangate_changes, chip.round, chip.cap) to Tint.Amber
                Chip.Ready -> words(R.string.plangate_ready) to Tint.Green
                Chip.Error -> words(R.string.plangate_error) to Tint.Red
                Chip.Planning -> words(R.string.plangate_planning) to Tint.Muted
            }
        return SessionBadge("plan", text, tint)
    }

    /** What the chip means for the operator. [stalled] is [canResolveStall]. */
    fun status(chip: Chip, stalled: Boolean): Words =
        words(
            when (chip) {
                Chip.View -> R.string.planpanel_status_view
                Chip.Edited -> R.string.planpanel_status_edited
                Chip.Reviewing -> R.string.planpanel_status_reviewing
                is Chip.Changes ->
                    if (stalled) R.string.planpanel_status_changes_stalled else R.string.planpanel_status_changes
                Chip.Ready -> R.string.planpanel_status_ready
                Chip.Error -> R.string.planpanel_status_error
                Chip.Planning -> R.string.planpanel_status_planning
            }
        )

    /** Null once the plan is being carried out: a list has no room for a chip that only opens it. */
    fun badge(session: Session, gate: PlanGate?, reviewing: Boolean): SessionBadge? =
        chip(session, gate, reviewing)?.takeIf { it != Chip.View && it != Chip.Edited }?.let(::label)

    /** The plan file changed after the approval. */
    fun edited(gate: PlanGate?): Boolean =
        gate != null && gate.approved && gate.livePlanHash != null && gate.livePlanHash != gate.planHash

    fun canRelease(session: Session, gate: PlanGate?): Boolean =
        gate?.approved == true && session.planPhase == Session.PlanPhase.planning

    /** Resuming with the findings, dismissing the stall and steering the agent are offered. */
    fun canResolveStall(session: Session, gate: PlanGate?, reviewing: Boolean): Boolean =
        gate != null &&
            session.planPhase == Session.PlanPhase.planning &&
            session.status != SessionStatus.running &&
            !reviewing &&
            gate.decision == PlanDecision.changes_requested &&
            gate.round >= gate.cap

    fun offersReview(session: Session, gate: PlanGate?): Boolean =
        when (session.planPhase) {
            Session.PlanPhase.planning -> true
            Session.PlanPhase.executing -> edited(gate)
            else -> false
        }

    /** Null when a review can start, and when none is offered. */
    fun reviewBlock(session: Session, gate: PlanGate?, reviewing: Boolean): ReviewBlock? =
        when {
            !offersReview(session, gate) -> null
            reviewing -> ReviewBlock.Reviewing
            gate?.approved == true && !edited(gate) -> ReviewBlock.Approved
            else -> null
        }

    /** The session waits for a decision about its plan, so it opens there (`IOSPlanPresentation.opensPlan`). */
    fun opensPlan(session: Session, gate: PlanGate?): Boolean =
        session.planPhase == Session.PlanPhase.planning &&
            (questionsUnanswered(gate) ||
                gate?.approved == true ||
                session.autopilotPaused ||
                session.status == SessionStatus.blocked ||
                (gate != null && gate.round >= gate.cap))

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
