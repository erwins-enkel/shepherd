package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.Session
import run.shepherd.android.machines.Explanation

/** The session's `/goal` (`IOSGoalChip.swift`). Only shown: Go stays the plan's own. */
data class GoalChip(val held: Boolean, val condition: String) {
    val label: Words
        get() = words(if (held) R.string.goalchip_label_held else R.string.goalchip_label)

    val description: Words
        get() = words(if (held) R.string.goalchip_aria_held else R.string.goalchip_aria_active, condition)

    val explanation: Explanation
        get() {
            fun section(label: Int, text: Words) = Explanation.Section(words(label), text)
            val goal = section(R.string.goalchip_tip_condition, Words.Plain(condition))
            return if (held)
                Explanation(
                    words(R.string.goalchip_tip_held_title),
                    words(R.string.goalchip_tip_held_summary),
                    listOf(
                        goal,
                        section(R.string.goalchip_tip_why_held, words(R.string.goalchip_tip_why_held_body)),
                        section(R.string.goalchip_tip_on_go, words(R.string.goalchip_tip_on_go_body)),
                    ),
                )
            else
                Explanation(
                    words(R.string.goalchip_tip_active_title),
                    words(R.string.goalchip_tip_active_summary),
                    listOf(goal, section(R.string.goalchip_tip_what_it_does, words(R.string.goalchip_tip_what_it_does_body))),
                )
        }

    companion object {
        fun of(session: Session): GoalChip? {
            val condition = session.goalCondition?.trim()?.ifEmpty { null } ?: return null
            return when (session.goalState) {
                Session.GoalState.active -> GoalChip(held = false, condition)
                // A goal still held after planning is a leftover.
                Session.GoalState.held -> GoalChip(held = true, condition).takeIf { session.planPhase == Session.PlanPhase.planning }
                else -> null
            }
        }
    }
}
