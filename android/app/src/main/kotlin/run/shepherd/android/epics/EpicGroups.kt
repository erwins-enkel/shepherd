package run.shepherd.android.epics

import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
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
    /** Those the list shows: first those of the epic's own server, then those that joined it from elsewhere. */
    val sessions: List<Session>,
    /** Null until the epic was read. */
    val digest: EpicDigest?,
    val cues: EpicCues,
    val hold: EpicHold?,
    val halt: EpicHalt?,
    val reviews: List<ArchivedReview>,
    val fold: EpicFold?,
    /** What the machine that leads it says; null for an epic of the server itself. It can only be looked at. */
    val remote: RemoteEpic? = null,
) {
    val repo: String
        get() = remote?.repoName ?: HerdPartition.repoName(key.repo)

    /** It runs or is paused, but nobody works on it in this list. */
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
        val child = entries[key]?.epic?.children?.firstOrNull { it.number == session.issueNumber }
        return key.takeUnless { IntegratedNote.isIntegrated(child, herd.git[session.id]) }
    }

    /**
     * The epics of [shown], those with sessions first. [all]: also the epics that lead a repository without a
     * session here, if the filter [repos] lets them through (empty means no filter). [joined]: what works on its
     * epics elsewhere. An empty list says that something does but isn't shown. A shelved session leaves its epic's
     * group, but the epic still has someone working on it.
     */
    fun of(
        shown: List<Session>,
        herd: HerdData,
        entries: Map<EpicKey, EpicEntry>,
        all: Boolean,
        repos: Set<String>,
        joined: Map<EpicKey, List<Joined>> = emptyMap(),
        stage: (Session) -> HerdStage,
    ): List<EpicGroup> {
        val members = shown.filter { it.shelved != true }.groupBy { epicOf(it, herd, entries) }.toMutableMap()
        for ((key, more) in joined) if (more.isNotEmpty()) members.putIfAbsent(key, emptyList())
        val worked =
            herd.sessions.filter { it.status != SessionStatus.archived }.mapNotNullTo(mutableSetOf()) { epicOf(it, herd, entries) }
        val sessionless =
            if (!all) emptyList()
            else
                herd.drain.orEmpty().values
                    .mapNotNull { drain -> drain.epicParent?.let { EpicKey(drain.repoPath, it) } }
                    .filter { (repos.isEmpty() || it.repo in repos) && it !in worked && it !in joined && runs(entries[it]?.epic) }
        fun group(key: EpicKey, sessions: List<Session>): EpicGroup {
            val digest = entries[key]?.epic?.let(::EpicDigest)
            val drain = herd.drain?.get(key.repo)
            val own = Members(sessions, sessions.map(stage), sessions.map(herd::shown), sessions.mapNotNull { digest?.child(it.id, it.issueNumber)?.number })
            val hold = EpicHold.of(drain, key.parent)
            return group(key, digest, own + Members.of(joined[key].orEmpty()), if (all) herd.sessions else null, hold, EpicHalt.of(drain, key.parent))
        }
        return members.mapNotNull { (key, sessions) -> key?.let { group(it, sessions) } }.sortedWith(order) +
            sessionless.map { group(it, emptyList()) }.sortedWith(order)
    }

    /**
     * The epics machines lead. [joined] as in [of]; [all]: also those without a session. [listed]: the sessions
     * their server knows on a machine.
     */
    fun ofMachines(
        epics: Map<EpicPlace, RemoteEpic>,
        joined: Map<EpicPlace, List<Joined>>,
        all: Boolean,
        listed: (EpicPlace) -> List<Session>,
    ): Map<EpicPlace, EpicGroup> =
        epics
            .filter { (place, remote) -> joined[place]?.isNotEmpty() ?: (all && runs(remote.epic)) }
            .mapValues { (place, remote) ->
                val sessions = listed(place)
                val hold = remote.hold { id -> sessions.any { it.id == id } }
                val digest = EpicDigest(remote.epic)
                val halt = EpicHalt.of(remote.drain, place.key.parent)
                group(place.key, digest, Members.of(joined[place].orEmpty()), if (all) sessions else null, hold, halt).copy(remote = remote)
            }
            .toList()
            .sortedWith(compareBy<Pair<EpicPlace, EpicGroup>> { it.second.sessionless }.thenBy(order) { it.second })
            .toMap()

    private val order = compareBy<EpicGroup, String>(NaturalOrder) { it.repo }.thenBy { it.key.parent }

    /** An epic's sessions, and in the same order where each stands. */
    private class Members(val sessions: List<Session>, val stages: List<HerdStage>, val shown: List<SessionStatus>, val children: List<Long>) {
        operator fun plus(more: Members) =
            Members(sessions + more.sessions, stages + more.stages, shown + more.shown, children + more.children)

        companion object {
            fun of(joined: List<Joined>) =
                Members(
                    joined.map { it.at.session },
                    joined.map { it.at.stage },
                    joined.map { it.at.herd.shown(it.at.session) },
                    joined.map { it.child.number },
                )
        }
    }

    /** [listed]: every session that could have a row of its own; null leaves out the pull requests without one. */
    private fun group(key: EpicKey, digest: EpicDigest?, members: Members, listed: List<Session>?, hold: EpicHold?, halt: EpicHalt?): EpicGroup {
        val reviews =
            if (listed == null || digest == null) emptyList()
            else EpicRules.archivedReviews(digest.epic, listed).filter { it.issue !in members.children }
        return EpicGroup(
            key = key,
            sessions = members.sessions,
            digest = digest,
            cues = cues(members),
            hold = hold,
            halt = halt,
            reviews = reviews,
            fold = digest?.fold((members.children + reviews.map { it.issue }).toSet())?.takeIf { it.count > 0 },
        )
    }

    /** Only what was really read shows an epic nobody works on. */
    private fun runs(epic: Epic?): Boolean {
        if (epic == null) return false
        val status = epic.run.status
        return (status == EpicRunStatus.running || status == EpicRunStatus.paused) && !epic.children.all { it.isMerged }
    }

    private fun cues(members: Members): EpicCues {
        val stages = members.stages.groupingBy { it }.eachCount()
        return EpicCues(
            ciFailed = stages[HerdStage.CiFailed] ?: 0,
            needsRework = stages[HerdStage.NeedsRework] ?: 0,
            mergeBlocked = stages[HerdStage.BranchProtectionBlocked] ?: 0,
            ready = stages[HerdStage.Ready] ?: 0,
            blocked = members.shown.count { it == SessionStatus.blocked },
        )
    }
}
