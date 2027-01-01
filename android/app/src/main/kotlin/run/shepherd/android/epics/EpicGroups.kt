package run.shepherd.android.epics

import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.NaturalOrder

/** What an epic's sessions are at that the operator should see while they are folded away. */
data class EpicCues(
    val ciFailed: Int = 0,
    val needsRework: Int = 0,
    val mergeBlocked: Int = 0,
    val ready: Int = 0,
    val blocked: Int = 0,
)

/** One epic in the session list. */
data class EpicGroup(
    val key: EpicKey,
    /** Those the list shows. */
    val sessions: List<Session>,
    /** Null until the epic was read. */
    val digest: EpicDigest?,
    val cues: EpicCues,
    val hold: EpicHold?,
    val halt: EpicHalt?,
    val reviews: List<ArchivedReview>,
    val fold: EpicFold?,
) {
    /** It runs or is paused, but nobody works on it here. */
    val sessionless: Boolean
        get() = sessions.isEmpty()
}

/** Which sessions are shown under their epic (`IOSMergedSessionPresentation.swift`). */
object EpicGroups {
    /**
     * The epic [session] is a child of. The session on the epic's own issue isn't one, nor is one whose pull
     * request is already in the epic: that work is done.
     */
    fun epicOf(session: Session, herd: HerdData, entries: Map<EpicKey, EpicEntry>): EpicKey? {
        val parent = session.epicParent?.takeIf { it != session.issueNumber } ?: return null
        val key = EpicKey(session.repoPath, parent)
        val integrated = entries[key]?.epic?.children?.firstOrNull { it.number == session.issueNumber }?.integratedPrNumber
        val git = herd.git[session.id]
        return key.takeUnless { integrated != null && git?.state == PrState.merged && git.number == integrated }
    }

    /**
     * The epics of [shown], those with sessions first. [all]: also the epics that lead a repository without a
     * session here, if the filter [repos] lets them through (empty means no filter).
     */
    fun of(
        shown: List<Session>,
        herd: HerdData,
        entries: Map<EpicKey, EpicEntry>,
        all: Boolean,
        repos: Set<String>,
        stage: (Session) -> HerdStage,
    ): List<EpicGroup> {
        val members = shown.groupBy { epicOf(it, herd, entries) }
        val worked =
            herd.sessions.filter { it.status != SessionStatus.archived }.mapNotNullTo(mutableSetOf()) { epicOf(it, herd, entries) }
        val sessionless =
            if (!all) emptyList()
            else
                herd.drain.orEmpty().values
                    .mapNotNull { drain -> drain.epicParent?.let { EpicKey(drain.repoPath, it) } }
                    .filter { (repos.isEmpty() || it.repo in repos) && it !in worked && runs(entries[it]) }
        val order = compareBy<EpicGroup, String>(NaturalOrder) { HerdPartition.repoName(it.key.repo) }.thenBy { it.key.parent }
        fun group(key: EpicKey, sessions: List<Session>): EpicGroup {
            val digest = entries[key]?.epic?.let(::EpicDigest)
            val reviews = if (all && digest != null) EpicRules.archivedReviews(digest.epic, herd.sessions) else emptyList()
            val rows = sessions.mapNotNull { digest?.child(it.id, it.issueNumber)?.number } + reviews.map { it.issue }
            return EpicGroup(
                key = key,
                sessions = sessions,
                digest = digest,
                cues = cues(sessions, herd, stage),
                hold = EpicHold.of(herd.drain?.get(key.repo), key.parent),
                halt = EpicHalt.of(herd.drain?.get(key.repo), key.parent),
                reviews = reviews,
                fold = digest?.fold(rows.toSet())?.takeIf { it.count > 0 },
            )
        }
        return members.mapNotNull { (key, sessions) -> key?.let { group(it, sessions) } }.sortedWith(order) +
            sessionless.map { group(it, emptyList()) }.sortedWith(order)
    }

    /** Only what was really read shows an epic nobody works on. */
    private fun runs(entry: EpicEntry?): Boolean {
        val epic = entry?.epic ?: return false
        val status = epic.run.status
        return (status == EpicRunStatus.running || status == EpicRunStatus.paused) && !epic.children.all { it.isMerged }
    }

    private fun cues(sessions: List<Session>, herd: HerdData, stage: (Session) -> HerdStage): EpicCues {
        val stages = sessions.groupingBy(stage).eachCount()
        return EpicCues(
            ciFailed = stages[HerdStage.CiFailed] ?: 0,
            needsRework = stages[HerdStage.NeedsRework] ?: 0,
            mergeBlocked = stages[HerdStage.BranchProtectionBlocked] ?: 0,
            ready = stages[HerdStage.Ready] ?: 0,
            blocked = sessions.count { HerdPartition.displayStatus(it, herd.workingBlocked) == SessionStatus.blocked },
        )
    }
}
