package run.shepherd.android.plan

import run.shepherd.android.R
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** The switch between planning and execution effort went wrong (`EffortSwitch.swift`). */
data class EffortSwitch(
    val line: Words,
    /** Go didn't happen because of it. Otherwise this is only for information. */
    val withheld: Boolean,
) {
    companion object {
        /** [refusal] is the code Go was just refused with, until the gate brings the same one. */
        fun of(session: Session, gate: PlanGate?, refusal: String?): EffortSwitch? {
            fun withheld(text: Int) =
                EffortSwitch(words(text, tier(session.executionEffort)), true).takeIf {
                    gate?.approved == true && session.planPhase == Session.PlanPhase.planning
                }
            return when (gate?.effortSwitchError?.value ?: refusal) {
                "busy" -> withheld(R.string.effort_switch_withheld_busy)
                "unconfirmed" -> withheld(R.string.effort_switch_withheld_unconfirmed)
                "restore_skipped",
                "restore_unconfirmed" ->
                    EffortSwitch(
                        words(R.string.effort_switch_not_restored, tier(session.activeEffort ?: session.effort)),
                        false,
                    )
                else -> null
            }
        }

        fun tier(effort: String?): Words = effort?.let(SessionCard::effortLabel) ?: words(R.string.effort_default)
    }
}
