package run.shepherd.android.epics

import run.shepherd.android.R
import run.shepherd.android.herd.words
import run.shepherd.android.machines.Explanation

/** What "How it works" explains (`IOSCompletedEpicsHelpSheet`, `IOSSucceededEpicsHelp`). */
object EpicHelp {
    val landing =
        explanation(
            R.string.integrated_epics_help_title,
            R.string.integrated_epics_help_summary,
            R.string.integrated_epics_help_landing_label to R.string.integrated_epics_help_landing,
            R.string.integrated_epics_help_you_label to R.string.integrated_epics_help_you,
            R.string.integrated_epics_dismiss to R.string.integrated_epics_help_remove,
            R.string.integrated_epics_help_excluded_label to R.string.integrated_epics_help_excluded,
        )

    val succeeded =
        explanation(
            R.string.succeeded_epics_help_title,
            R.string.succeeded_epics_help_summary,
            R.string.succeeded_epics_ack to R.string.succeeded_epics_help_confirm,
            R.string.succeeded_epics_help_not_label to R.string.succeeded_epics_help_not,
            R.string.succeeded_epics_help_scope_label to R.string.succeeded_epics_help_scope,
        )

    private fun explanation(title: Int, summary: Int, vararg sections: Pair<Int, Int>) =
        Explanation(words(title), words(summary), sections.map { (label, text) -> Explanation.Section(words(label), words(text)) })
}
