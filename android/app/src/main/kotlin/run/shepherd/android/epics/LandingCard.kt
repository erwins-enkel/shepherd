package run.shepherd.android.epics

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.CompletedEpic.LandingRebasePauseReason
import run.shepherd.android.api.models.EpicLandingState
import run.shepherd.android.api.models.LandingCiRepairStage
import run.shepherd.android.api.models.LandingCiRerunStage
import run.shepherd.android.api.models.LandingStageStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.server.LandingAction

/** How far the landing of a finished epic is (`CompletedEpicPresentation.swift`). */
enum class LandingSituation(val turn: LandingTurn) {
    Preparing(LandingTurn.Nobody),
    Checking(LandingTurn.Nobody),
    Repairing(LandingTurn.Nobody),
    CiRetrying(LandingTurn.Nobody),
    Landing(LandingTurn.Nobody),
    CiFailed(LandingTurn.Operator),
    Conflicts(LandingTurn.Operator),
    NothingToLand(LandingTurn.Operator),
    Error(LandingTurn.Operator),
    NotReady(LandingTurn.Operator),
    Ready(LandingTurn.Ready),
    Landed(LandingTurn.Done),
}

/** Whose turn it is, in the order of the band. */
enum class LandingTurn(@StringRes val label: Int) {
    Ready(R.string.integrated_epics_turn_ready),
    Operator(R.string.integrated_epics_turn_you),
    /** Shepherd is on it. */
    Nobody(R.string.integrated_epics_turn_nothing),
    Done(R.string.integrated_epics_turn_done);

    val waits: Boolean
        get() = this == Ready || this == Operator
}

/** @param sending the request to land it is under way; the merge happens during it. */
class LandingStatus(private val epic: CompletedEpic, sending: Boolean = false) {
    private val open = epic.landingState == EpicLandingState.`open`
    private val paused = epic.landingRebasePauseReason
    private val automation = epic.landingCiAutomation

    private val retrying = setOf(LandingStageStatus.pending, LandingStageStatus.running)
    val onlyReruns: Boolean = automation?.reruns?.status in retrying

    /** What is being repaired: conflicts, or else the checks. */
    val repairsConflicts: Boolean = epic.landingMergeable == false || paused == LandingRebasePauseReason.conflict

    val situation: LandingSituation = if (sending && open) LandingSituation.Landing else situation()

    private fun situation(): LandingSituation {
        when (epic.landingState) {
            EpicLandingState.pending -> return LandingSituation.Preparing
            EpicLandingState.none -> return LandingSituation.NothingToLand
            EpicLandingState.merged -> return LandingSituation.Landed
            EpicLandingState.error -> return LandingSituation.Error
            // Nothing can be said about a state this app doesn't know.
            EpicLandingState.unknown_default_open_api -> return LandingSituation.Checking
            EpicLandingState.`open` -> Unit
        }
        if (epic.landingRepairing == true) return LandingSituation.Repairing
        if (paused != null || epic.landingMergeable == false) return LandingSituation.Conflicts
        val checks = epic.landingChecks
        // A red check is the operator's only once Shepherd has nothing left to try.
        if (checks == ChecksState.failure)
            return if (onlyReruns || automation?.repair?.status in retrying) LandingSituation.CiRetrying else LandingSituation.CiFailed
        if (checks == ChecksState.pending && automation?.reruns?.status == LandingStageStatus.running) return LandingSituation.CiRetrying
        if (epic.landingReady == true && epic.landingPrNumber != null) return LandingSituation.Ready
        if (checks == ChecksState.success && epic.landingMergeable == true) return LandingSituation.NotReady
        return LandingSituation.Checking
    }

    val turn: LandingTurn
        get() = situation.turn

    val canLand: Boolean
        get() = situation == LandingSituation.Ready

    val canResolveConflicts: Boolean = open && epic.landingRepairing != true && repairsConflicts

    private val onGithub = automation?.reruns?.skipReason != LandingCiRerunStage.SkipReason.noMinusGithub

    /** The server repairs only a pull request that is red for good, and only on GitHub. */
    val canRepairCi: Boolean =
        (situation == LandingSituation.CiFailed || situation == LandingSituation.CiRetrying) &&
            epic.landingChecks == ChecksState.failure &&
            onGithub

    enum class CiFailure {
        Exhausted, AfterRepair, DrainOff, Unsupported
    }

    val ciFailure: CiFailure =
        when {
            !onGithub -> CiFailure.Unsupported
            automation?.repair?.status == LandingStageStatus.done -> CiFailure.AfterRepair
            automation?.repair?.skipReason == LandingCiRepairStage.SkipReason.autoMinusDrainMinusOff -> CiFailure.DrainOff
            else -> CiFailure.Exhausted
        }

    /** The server still finds out whether it can be merged, as opposed to not having said anything. */
    val computing: Boolean =
        epic.landingChecks == ChecksState.pending || (epic.landingChecks != null && epic.landingMergeable == null)
}

/** One finished epic that isn't in the main branch yet, or only just (`IntegratedEpicRow.svelte`). */
class LandingCard(epic: CompletedEpic, now: Long, sending: Boolean = false) {
    enum class Marker {
        Done, Running, Failed, Warning, Ready, Open
    }

    data class Step(val label: Words, val value: Words, val detail: Words?, val marker: Marker)

    data class Child(val ref: Words, val url: String?, val title: String?, val note: Words)

    sealed interface Target {
        data class Act(val action: LandingAction) : Target

        data class Link(val url: String) : Target

        data class OpenSession(val id: String) : Target
    }

    data class Button(val target: Target, val label: Words, /** The one this state is about. */ val main: Boolean)

    data class Question(val title: Words, val body: Words, val warning: Words?)

    val key = epic.key
    val status = LandingStatus(epic, sending)
    private val situation = status.situation
    private val open = epic.landingState == EpicLandingState.`open`
    private val number = epic.landingPrNumber
    private val parent = epic.parentIssueNumber
    private val total = epic.children.size
    private val included = epic.children.count { it.integrated }
    private val unacknowledged = epic.migrationPaths.isNotEmpty() && epic.migrationsAckedAt == null
    private val acknowledges = !open && unacknowledged
    private val removable = situation == LandingSituation.NothingToLand || situation == LandingSituation.Landed
    private val prUrl = EpicRules.safeUrl(epic.landingPrUrl)
    private val pause = epic.landingRebasePauseReason

    val title: String = epic.parentTitle
    val finished: Words = words(R.string.integrated_epics_finished_ago, DoneRules.ago(now - epic.completedAt))

    /** What has been left lying for too long. */
    val flags: List<Words> = buildList {
        if (epic.landingStrandedAt?.let { now > it } ?: (epic.landingStranded == true))
            add(words(R.string.integrated_epics_land_stranded, DoneRules.ago(now - epic.completedAt)))
        if (epic.landingNoCiHold == true) add(words(R.string.integrated_epics_land_no_ci))
        val since = epic.landingConflictSince
        if (since != null && epic.landingConflictStrandedAt?.let { now > it } ?: (epic.landingConflictStranded == true))
            add(words(R.string.integrated_epics_land_conflict_stranded, DoneRules.ago(now - since)))
    }

    /** [nameless] when the pull request has no number. */
    private fun withPr(@StringRes named: Int, @StringRes nameless: Int): Words = number?.let { words(named, it) } ?: words(nameless)

    private val pauseText: Int? =
        when (pause) {
            LandingRebasePauseReason.cap -> R.string.integrated_epics_rebase_paused_cap
            LandingRebasePauseReason.conflict -> R.string.integrated_epics_rebase_paused_conflict
            LandingRebasePauseReason.driver -> R.string.integrated_epics_rebase_paused_driver
            LandingRebasePauseReason.unknown_default_open_api,
            null -> null
        }

    private val retryHeading =
        if (status.onlyReruns) R.string.integrated_epics_heading_ci_retrying_reruns else R.string.integrated_epics_heading_ci_retrying_repair
    private val repairHeading =
        if (status.repairsConflicts) R.string.integrated_epics_heading_repairing_conflicts else R.string.integrated_epics_heading_repairing_ci

    /** What the card says while it is folded. */
    val summary: Words =
        when (situation) {
            LandingSituation.Landing -> words(R.string.integrated_epics_short_landing, number ?: "")
            LandingSituation.Preparing -> words(R.string.integrated_epics_short_preparing)
            LandingSituation.Checking ->
                if (status.computing && number != null) words(R.string.integrated_epics_short_checking, number)
                else words(R.string.integrated_epics_heading_unknown)
            LandingSituation.CiRetrying -> words(retryHeading)
            LandingSituation.Repairing -> words(repairHeading)
            LandingSituation.CiFailed -> withPr(R.string.integrated_epics_short_ci_failed, R.string.integrated_epics_heading_ci_failed_nonum)
            LandingSituation.Conflicts ->
                if (pauseText != null && pause != LandingRebasePauseReason.conflict) words(pauseText)
                else withPr(R.string.integrated_epics_short_conflicts, R.string.integrated_epics_heading_conflicts_nonum)
            LandingSituation.NothingToLand -> words(R.string.integrated_epics_heading_none)
            LandingSituation.Ready -> words(R.string.integrated_epics_short_ready, number ?: "")
            LandingSituation.Landed -> words(R.string.integrated_epics_path_landed)
            LandingSituation.Error -> words(R.string.integrated_epics_landing_failed)
            LandingSituation.NotReady -> words(R.string.integrated_epics_heading_not_ready)
        }

    private class Copy(val heading: Words, val body: Words, @StringRes val status: Int, /** Why it can't be landed. */ @StringRes val locked: Int? = null)

    private val copy: Copy =
        when (situation) {
            LandingSituation.Preparing ->
                Copy(
                    words(R.string.integrated_epics_heading_preparing),
                    words(R.string.integrated_epics_body_preparing),
                    R.string.integrated_epics_status_preparing,
                )
            LandingSituation.Checking ->
                if (status.computing)
                    Copy(
                        withPr(R.string.integrated_epics_heading_checking, R.string.integrated_epics_heading_unknown),
                        words(R.string.integrated_epics_body_checking),
                        R.string.integrated_epics_status_checking,
                        R.string.integrated_epics_land_not_ready_computing,
                    )
                else
                    Copy(
                        words(R.string.integrated_epics_heading_unknown),
                        words(R.string.integrated_epics_body_unknown),
                        R.string.integrated_epics_status_unknown,
                        R.string.integrated_epics_land_not_ready_generic,
                    )
            LandingSituation.Repairing ->
                Copy(
                    words(repairHeading),
                    words(
                        if (status.repairsConflicts) R.string.integrated_epics_body_repairing_conflicts
                        else R.string.integrated_epics_body_repairing_ci
                    ),
                    R.string.integrated_epics_status_repairing,
                    R.string.integrated_epics_land_not_ready_repairing,
                )
            LandingSituation.CiRetrying ->
                Copy(
                    words(retryHeading),
                    words(
                        if (status.onlyReruns) R.string.integrated_epics_body_ci_retrying_reruns
                        else R.string.integrated_epics_body_ci_retrying_repair
                    ),
                    R.string.integrated_epics_status_ci_retrying,
                    R.string.integrated_epics_land_not_ready_ci_failing,
                )
            LandingSituation.CiFailed ->
                Copy(
                    if (status.ciFailure == LandingStatus.CiFailure.AfterRepair) words(R.string.integrated_epics_heading_ci_after_repair)
                    else withPr(R.string.integrated_epics_heading_ci_failed, R.string.integrated_epics_heading_ci_failed_nonum),
                    words(
                        when (status.ciFailure) {
                            LandingStatus.CiFailure.AfterRepair -> R.string.integrated_epics_body_ci_after_repair
                            LandingStatus.CiFailure.DrainOff -> R.string.integrated_epics_body_ci_drain_off
                            LandingStatus.CiFailure.Unsupported -> R.string.integrated_epics_body_ci_failed
                            LandingStatus.CiFailure.Exhausted -> R.string.integrated_epics_body_ci_exhausted
                        }
                    ),
                    R.string.integrated_epics_status_ci_failed,
                    R.string.integrated_epics_land_not_ready_ci_failing,
                )
            LandingSituation.Conflicts ->
                Copy(
                    pauseText?.let { words(it) }
                        ?: withPr(R.string.integrated_epics_heading_conflicts, R.string.integrated_epics_heading_conflicts_nonum),
                    words(
                        if (status.canResolveConflicts) R.string.integrated_epics_body_conflicts else R.string.integrated_epics_body_paused
                    ),
                    if (pauseText != null) R.string.integrated_epics_status_paused else R.string.integrated_epics_status_conflicts,
                    if (status.canResolveConflicts) R.string.integrated_epics_land_not_ready_conflicts
                    else R.string.integrated_epics_land_not_ready_generic,
                )
            LandingSituation.NothingToLand ->
                Copy(
                    words(R.string.integrated_epics_heading_none),
                    if (included == 0) words(R.string.integrated_epics_body_nothing_merged, parent)
                    else words(R.string.integrated_epics_body_nothing_left),
                    R.string.integrated_epics_status_none,
                )
            LandingSituation.Ready ->
                Copy(
                    words(R.string.integrated_epics_heading_ready),
                    words(R.string.integrated_epics_body_ready, number ?: "", parent),
                    R.string.integrated_epics_status_ready,
                )
            LandingSituation.Landing ->
                Copy(
                    words(R.string.integrated_epics_heading_landing, number ?: ""),
                    words(R.string.integrated_epics_body_landing),
                    R.string.integrated_epics_status_landing,
                )
            LandingSituation.Landed ->
                Copy(
                    words(R.string.integrated_epics_path_landed),
                    number?.let { words(R.string.integrated_epics_body_landed, it, parent) }
                        ?: words(R.string.integrated_epics_body_landed_nonum),
                    R.string.integrated_epics_status_merged,
                )
            LandingSituation.Error ->
                Copy(
                    words(R.string.integrated_epics_landing_failed),
                    words(R.string.integrated_epics_body_error),
                    R.string.integrated_epics_status_error,
                )
            LandingSituation.NotReady ->
                Copy(
                    words(R.string.integrated_epics_heading_not_ready),
                    words(R.string.integrated_epics_body_not_ready),
                    R.string.integrated_epics_status_not_ready,
                    R.string.integrated_epics_land_not_ready_generic,
                )
        }

    val heading: Words
        get() = copy.heading

    val body: Words
        get() = copy.body

    /** Why it can't be landed yet; null when that isn't the question. */
    val locked: Words? = copy.locked?.takeIf { open }?.let { words(it) }

    /** The way to the main branch. */
    val steps: List<Step> =
        listOf(
            Step(
                words(R.string.integrated_epics_path_tasks),
                Words.Plain("$total/$total"),
                words(R.string.integrated_epics_path_counts, included, total - included),
                Marker.Done,
            ),
            Step(
                words(R.string.integrated_epics_path_collected),
                words(R.string.integrated_epics_path_pr_count, included),
                epic.integrationBranch?.let(Words::Plain) ?: words(R.string.integrated_epics_path_branch_unknown),
                if (included > 0) Marker.Done else Marker.Open,
            ),
            Step(
                withPr(R.string.integrated_epics_path_landing, R.string.integrated_epics_path_landing_nonum),
                words(copy.status),
                null,
                when (situation) {
                    LandingSituation.Ready -> Marker.Ready
                    LandingSituation.Landed -> Marker.Done
                    LandingSituation.CiFailed -> Marker.Failed
                    LandingSituation.Conflicts,
                    LandingSituation.Error -> Marker.Warning
                    LandingSituation.NothingToLand,
                    LandingSituation.NotReady -> Marker.Open
                    else -> Marker.Running
                },
            ),
            Step(
                words(R.string.integrated_epics_path_landed),
                Words.Plain(""),
                null,
                if (situation == LandingSituation.Landed) Marker.Done else Marker.Open,
            ),
        )

    val buttons: List<Button> = buildList {
        fun act(action: LandingAction, @StringRes label: Int, main: Boolean = true) = add(Button(Target.Act(action), words(label), main))
        fun link(url: String?, @StringRes label: Int, main: Boolean = true) {
            if (url != null) add(Button(Target.Link(url), words(label), main))
        }
        val session = epic.landingCiAutomation?.repair?.sessionId
        fun open(@StringRes label: Int) {
            if (session != null) add(Button(Target.OpenSession(session), words(label), false))
        }
        val checks = prUrl?.let { "${it.trimEnd('/')}/checks" }
        when (situation) {
            LandingSituation.Ready -> act(LandingAction.Land, R.string.integrated_epics_land)
            LandingSituation.CiFailed,
            LandingSituation.CiRetrying -> {
                val failed = situation == LandingSituation.CiFailed
                if (status.canRepairCi) {
                    val again = failed && status.ciFailure == LandingStatus.CiFailure.AfterRepair
                    act(
                        LandingAction.RepairCi,
                        if (again) R.string.integrated_epics_repair_ci_again else R.string.integrated_epics_repair_ci,
                        main = failed,
                    )
                    if (again) open(R.string.integrated_epics_last_session)
                }
                link(checks, R.string.integrated_epics_view_checks, main = failed && !status.canRepairCi)
            }
            LandingSituation.Repairing -> open(R.string.integrated_epics_open_session)
            LandingSituation.Conflicts ->
                if (status.canResolveConflicts) act(LandingAction.ResolveConflicts, R.string.integrated_epics_resolve_conflicts)
            LandingSituation.NothingToLand -> link(epic.issueUrl, R.string.integrated_epics_open_issue)
            LandingSituation.NotReady -> link(prUrl, R.string.integrated_epics_open_pr)
            else -> Unit
        }
        if (acknowledges) act(LandingAction.AckMigrations, R.string.integrated_epics_ack_migrations)
        else if (removable) act(LandingAction.Dismiss, R.string.integrated_epics_dismiss, main = situation == LandingSituation.Landed)
    }

    val notes: List<Words> = buildList {
        if (status.canRepairCi) add(words(R.string.integrated_epics_repair_ci_hint))
        if (acknowledges) add(words(R.string.epic_migrations_pending, epic.migrationPaths.size))
        else if (removable) add(words(R.string.integrated_epics_dismiss_hint))
    }

    val childrenHeading: Words = words(R.string.integrated_epics_children_heading, included, total)
    val children: List<Child> =
        epic.children.map { child ->
            val inPr = child.integrated && (child.prNumber != null || child.prUrl != null)
            Child(
                ref =
                    if (!inPr) Words.Plain("#${child.number}")
                    else child.prNumber?.let { words(R.string.integrated_epics_pr_ref, it) } ?: words(R.string.integrated_epics_pr_ref_nonum),
                url = EpicRules.safeUrl(if (inPr) child.prUrl else child.url),
                title = child.title.takeIf { it != "#${child.number}" },
                note =
                    if (child.integrated)
                        words(R.string.integrated_epics_child_merged_ago, DoneRules.ago(now - (child.mergedAt ?: epic.completedAt)))
                    else words(R.string.integrated_epics_child_closed),
            )
        }

    /** What is asked before it lands; null when it can't. */
    val question: Question? =
        number
            ?.takeIf { status.canLand }
            ?.let {
                Question(
                    words(R.string.integrated_epics_land_confirm_prompt, it),
                    words(R.string.integrated_epics_land_confirm_body, included, parent),
                    words(R.string.integrated_epics_land_confirm_migration_warn, epic.migrationPaths.size).takeIf { unacknowledged },
                )
            }

    companion object {
        /** By whose turn it is; the server's order decides among equals. */
        fun sorted(epics: List<CompletedEpic>, sending: Set<EpicKey> = emptySet()): List<CompletedEpic> =
            epics.sortedBy { LandingStatus(it, it.key in sending).turn }

        /** How many wait for the operator. */
        fun waiting(epics: List<CompletedEpic>, sending: Set<EpicKey> = emptySet()): Int =
            epics.count { LandingStatus(it, it.key in sending).turn.waits }

        fun waitingText(count: Int): Words =
            if (count == 1) words(R.string.native_epics_waiting_on_you_one) else words(R.string.integrated_epics_waiting_on_you, count)
    }
}

/** The epic's own issue, next to those of its children. */
val CompletedEpic.issueUrl: String?
    get() = children.firstNotNullOfOrNull { EpicRules.forgeUrl(it.url, "issues", parentIssueNumber) }
