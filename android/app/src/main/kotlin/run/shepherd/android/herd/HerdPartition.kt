package run.shepherd.android.herd

import java.text.Collator
import run.shepherd.android.R
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus

/** The views of the home screen, in their order. Only [All] and [Ready] show running sessions. */
enum class HerdLens(val label: Int, val description: Int, val glyph: String) {
    Next(R.string.herd_seg_next, R.string.herd_next_title, "↑"),
    All(R.string.topbar_herd_label, R.string.herd_all_title, "▦"),
    Ready(R.string.herd_seg_ready, R.string.herd_ready_title, "▤"),
    Done(R.string.herd_seg_done, R.string.herd_done_title, "✓"),
    Open(R.string.herd_seg_owed, R.string.herd_owed_title, "☑");

    val ofSessions: Boolean
        get() = this == All || this == Ready
}

/** The lifecycle stages from top to bottom. [HerdClassifier] decides which one applies. */
enum class HerdStage {
    Active, ReviewerRunning, ReworkRunning, CiRunning, CiFailed, NeedsRework, BranchProtectionBlocked,
    WaitingOnReviewer, WaitingOnMerger, DraftAwaitingSignoff, AwaitingMerge, Ready, Merging, Merged, Shelved;

    /** Null for [Active], which has no heading. [who] is the one person a handoff names. */
    fun headingKey(who: String? = null): Int? =
        when (this) {
            Active -> null
            CiRunning -> R.string.herd_ci_running_group
            CiFailed -> R.string.herd_ci_failed_group
            ReviewerRunning -> R.string.herd_reviewer_running_group
            ReworkRunning -> R.string.herd_rework_running_group
            NeedsRework -> R.string.herd_changes_requested_group
            BranchProtectionBlocked -> R.string.herd_merge_blocked_group
            WaitingOnReviewer ->
                if (who == null) R.string.herd_waiting_reviewer_group_multi else R.string.herd_waiting_reviewer_group
            WaitingOnMerger ->
                if (who == null) R.string.herd_waiting_merger_group_multi else R.string.herd_waiting_merger_group
            DraftAwaitingSignoff -> R.string.herd_draft_awaiting_signoff_group
            AwaitingMerge -> R.string.herd_awaiting_merge_group
            Ready -> R.string.herd_ready_group
            Merging -> R.string.herd_merging_group
            Merged -> R.string.herd_merged_group
            Shelved -> R.string.herd_shelved_group
        }

    /** What the group is about. As on the web two have no text. */
    val help: Int?
        get() =
            when (this) {
                Active -> R.string.herd_help_active
                CiRunning -> R.string.herd_help_ci_running
                CiFailed -> R.string.herd_help_ci_failed
                ReviewerRunning -> R.string.herd_help_reviewing
                ReworkRunning -> R.string.herd_help_rework
                WaitingOnReviewer -> R.string.herd_help_waiting_reviewer
                WaitingOnMerger -> R.string.herd_help_waiting_merger
                DraftAwaitingSignoff -> R.string.herd_help_draft_signoff
                AwaitingMerge -> R.string.herd_help_your_turn
                Ready -> R.string.herd_help_ready
                Merging -> R.string.herd_help_merging
                Merged -> R.string.herd_help_merged
                Shelved -> R.string.herd_help_shelved
                NeedsRework,
                BranchProtectionBlocked -> null
            }
}

/** One repository to filter by: checkouts in several places that share a name are one. */
data class RepoChip(val name: String, val paths: Set<String>, val count: Int)

data class HerdGroup(val stage: HerdStage, val sessions: List<Session>)

/** What the header and the repository headings count, in their order (`IOSHerdStatus.swift`). */
enum class HerdStatus(val label: Int) {
    Running(R.string.topbar_working_label),
    Idle(R.string.topbar_idle_label),
    Blocked(R.string.topbar_blocked_label),
    Merge(R.string.topbar_merge_label);

    companion object {
        /** From the status shown, not the raw one. Null when it counts as none of these, like a shelved one that rests. */
        fun of(shown: SessionStatus, stage: HerdStage): HerdStatus? =
            when {
                shown == SessionStatus.running -> Running
                stage == HerdStage.Shelved -> null
                else -> resting(shown, stage)
            }

        private fun resting(shown: SessionStatus, stage: HerdStage): HerdStatus? =
            when (shown) {
                SessionStatus.blocked -> Blocked
                SessionStatus.idle, SessionStatus.done ->
                    if (stage == HerdStage.AwaitingMerge || stage == HerdStage.Ready) Merge
                    else if (shown == SessionStatus.idle) Idle
                    else null
                else -> null
            }
    }
}

data class RepoRow(val session: Session, val stage: HerdStage, val status: HerdStatus?) {
    /** What the repository heading can't say about the stage. */
    val stageTag: Int?
        get() =
            when {
                status == HerdStatus.Merge -> R.string.topbar_merge_label
                stage == HerdStage.WaitingOnReviewer -> R.string.herd_stage_name_waiting_reviewer
                stage == HerdStage.WaitingOnMerger -> R.string.herd_stage_name_waiting_merger
                stage == HerdStage.Shelved -> R.string.herd_stage_name_shelved
                else -> null
            }
}

data class RepoSection(val name: String, val rows: List<RepoRow>) {
    val counts: Map<HerdStatus, Int> = rows.mapNotNull { it.status }.groupingBy { it }.eachCount()
}

/** Which sessions the list shows and how it groups them (`HerdPartition.swift`). */
object HerdPartition {
    /** After this long a merge mark no longer counts. */
    const val MERGING_WINDOW_MS = 24 * 60 * 60 * 1_000L

    /**
     * A blocked session that still produces output is shown as running, and so is a resting one with a
     * command in the background (`display-status.ts`). Only what is shown uses this; what decides
     * something reads the raw status.
     */
    fun displayStatus(
        session: Session,
        workingBlocked: Map<String, Boolean>,
        backgroundBusy: Map<String, Boolean> = emptyMap(),
    ): SessionStatus =
        when (session.status) {
            SessionStatus.blocked -> if (workingBlocked[session.id] == true) SessionStatus.running else session.status
            SessionStatus.idle,
            SessionStatus.done -> if (backgroundBusy[session.id] == true) SessionStatus.running else session.status
            else -> session.status
        }

    fun repoName(path: String): String = path.trimEnd('/').substringAfterLast('/')

    /** One per repository with sessions that aren't archived. */
    fun repoChips(sessions: List<Session>): List<RepoChip> =
        chipsOf(sessions.filter { it.status != SessionStatus.archived }.map { it.repoPath })

    /** One per repository among [paths], which has a path for each row. */
    fun chipsOf(paths: List<String>): List<RepoChip> =
        paths
            .groupBy(::repoName)
            .map { (name, rows) -> RepoChip(name, rows.toSet(), rows.size) }
            .sortedWith(compareBy(NaturalOrder) { it.name })

    /** No selection means no filter. */
    fun filter(sessions: List<Session>, repos: Set<String>): List<Session> =
        if (repos.isEmpty()) sessions else sessions.filter { it.repoPath in repos }

    /** Someone or something else has these, or the operator put them aside. A failed CI run and a draft are the operator's. */
    private val notYourTurn =
        setOf(HerdStage.CiRunning, HerdStage.WaitingOnReviewer, HerdStage.WaitingOnMerger, HerdStage.Merging, HerdStage.Shelved)

    fun shown(
        sessions: List<Session>,
        lens: HerdLens,
        display: (Session) -> SessionStatus,
        stage: (Session) -> HerdStage,
        inReview: (Session) -> Boolean,
    ): List<Session> =
        when (lens) {
            HerdLens.All -> sessions
            HerdLens.Next,
            HerdLens.Done,
            HerdLens.Open -> emptyList()
            HerdLens.Ready ->
                sessions.filter { session ->
                    // The operator's own shell always stays.
                    session.terminal == true ||
                        (display(session) != SessionStatus.running &&
                            !inReview(session) &&
                            stage(session) !in notYourTurn)
                }
        }

    fun isMerging(session: Session, now: Long): Boolean =
        session.mergingSince?.let { now - it < MERGING_WINDOW_MS } ?: false

    /** In stage order without the empty ones. Within a group the server's order stays. */
    fun groups(sessions: List<Session>, stage: (Session) -> HerdStage): List<HerdGroup> {
        val byStage = sessions.groupBy(stage)
        return HerdStage.entries.mapNotNull { at -> byStage[at]?.let { HerdGroup(at, it) } }
    }

    /** Null for the group without a heading. */
    fun heading(group: HerdGroup, git: Map<String, GitState>): Words? {
        val names = group.sessions.map { git[it.id]?.handoffWho?.ifEmpty { null } }.distinct()
        val count = group.sessions.size
        if (names == listOf(null)) {
            if (group.stage == HerdStage.WaitingOnReviewer)
                return words(R.string.herd_waiting_reviewer_group_maintainers, count)
            if (group.stage == HerdStage.WaitingOnMerger)
                return words(R.string.herd_waiting_merger_group_maintainers, count)
        }
        val who = names.singleOrNull()
        val key = group.stage.headingKey(who) ?: return null
        val named = group.stage == HerdStage.WaitingOnReviewer || group.stage == HerdStage.WaitingOnMerger
        return if (who != null && named) words(key, who, count) else words(key, count)
    }

    /** The same rows by repository. Within one they keep the order of the stages. */
    fun repoSections(
        groups: List<HerdGroup>,
        workingBlocked: Map<String, Boolean>,
    ): List<RepoSection> =
        groups
            .flatMap { group ->
                group.sessions.map {
                    RepoRow(it, group.stage, HerdStatus.of(displayStatus(it, workingBlocked), group.stage))
                }
            }
            .groupBy { repoName(it.session.repoPath) }
            .map { (name, rows) -> RepoSection(name, rows) }
            .sortedWith(compareBy(NaturalOrder) { it.name })

    /** Which quota ran out. The plan's own badge already shows [BlockReason.QuotaKind.plan]. */
    fun quotaKind(block: BlockReason?): BlockReason.QuotaKind? =
        block?.takeIf { it.shape == BlockReason.Shape.quota }?.quotaKind?.takeIf {
            it != BlockReason.QuotaKind.plan && it != BlockReason.QuotaKind.unknown_default_open_api
        }
}

/** As a person sorts: "Ä" beside "a", and "repo10" after "repo9". */
object NaturalOrder : Comparator<String> {
    private val parts = Regex("[0-9]+|[^0-9]+")

    override fun compare(a: String, b: String): Int {
        val collator = Collator.getInstance()
        val left = parts.findAll(a).map { it.value }.toList()
        val right = parts.findAll(b).map { it.value }.toList()
        for ((x, y) in left.zip(right)) {
            val order =
                if (x[0] in '0'..'9' && y[0] in '0'..'9') x.toBigInteger().compareTo(y.toBigInteger())
                else collator.compare(x, y)
            if (order != 0) return order
        }
        return (left.size - right.size).takeIf { it != 0 } ?: a.compareTo(b)
    }
}
