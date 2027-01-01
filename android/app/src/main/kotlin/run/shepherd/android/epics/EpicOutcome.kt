package run.shepherd.android.epics

import run.shepherd.android.R
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.server.LandingAction

/** An epic that is over, and how it ended (`EpicOutcomePresentation.swift`). [stamp] writes a time. */
class EpicOutcome(val epic: CompletedEpic, now: Long, stamp: (Long) -> String) {
    data class Child(val number: Long, val title: String?, val note: Words, val issueUrl: String?, val prUrl: String?)

    private val total = epic.children.size
    private val included = epic.children.count { it.integrated }
    private val incremental = epic.outcome == CompletedEpic.Outcome.incremental
    private val migrations = epic.migrationPaths.isNotEmpty() && epic.migrationsAckedAt == null

    val succeeded: Boolean = succeeded(epic)
    val chip: Words = words(if (succeeded) R.string.succeeded_epics_chip else R.string.epic_history_closed_chip)
    val ago: Words? = words(R.string.succeeded_epics_ago, DoneRules.ago(now - endedAt(epic))).takeIf { succeeded }
    val summary: Words =
        when {
            !succeeded -> words(R.string.epic_history_closed_body)
            incremental -> words(R.string.succeeded_epics_short_incremental, total)
            else ->
                epic.landingPrNumber?.let { words(R.string.succeeded_epics_short_landed, included, total, it) }
                    ?: words(R.string.succeeded_epics_short_landed_nonum, included, total)
        }

    /** What confirming it does on the server; null when there is nothing to confirm. */
    val confirm: LandingAction? =
        (if (migrations) LandingAction.AckMigrations else LandingAction.Acknowledge).takeIf {
            succeeded && epic.acknowledgedAt == null
        }
    val confirmLabel: Words = words(if (migrations) R.string.succeeded_epics_ack_migrations else R.string.succeeded_epics_ack)
    val warning: Words? = words(R.string.epic_migrations_pending, epic.migrationPaths.size).takeIf { migrations }

    val facts: List<Pair<Words, Words>> =
        if (succeeded)
            listOf(
                words(R.string.epic_history_completed_label) to Words.Plain(stamp(endedAt(epic))),
                words(R.string.epic_history_confirmed_label) to
                    (epic.acknowledgedAt?.let { Words.Plain(stamp(it)) } ?: words(R.string.epic_history_unconfirmed)),
            )
        else
            listOf(
                listOf(words(R.string.epic_history_done_label), Words.Plain("$included/$total")).joined(" ") to
                    Words.Plain(stamp(epic.completedAt))
            )

    val landingUrl: String? = EpicRules.safeUrl(epic.landingPrUrl)
    val childrenHeading: Words = words(R.string.succeeded_epics_children_heading, included, total)
    val children: List<Child> =
        epic.children.map { child ->
            Child(
                number = child.number,
                title = child.title.takeIf { it != "#${child.number}" },
                note =
                    if (!child.integrated) words(R.string.integrated_epics_child_closed)
                    else
                        child.prNumber?.let { words(R.string.integrated_epics_pr_ref, it) }
                            ?: words(R.string.integrated_epics_pr_ref_nonum),
                issueUrl = EpicRules.safeUrl(child.url),
                prUrl = EpicRules.safeUrl(child.prUrl).takeIf { child.integrated },
            )
        }

    companion object {
        /** It is in the main branch. An outcome this app doesn't know isn't taken for one. */
        fun succeeded(epic: CompletedEpic): Boolean =
            epic.outcome == CompletedEpic.Outcome.landed || epic.outcome == CompletedEpic.Outcome.incremental

        fun endedAt(epic: CompletedEpic): Long = epic.succeededAt ?: epic.completedAt

        fun sorted(epics: List<CompletedEpic>): List<CompletedEpic> = epics.sortedByDescending(::endedAt)
    }
}
