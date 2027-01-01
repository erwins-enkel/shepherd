package run.shepherd.android.epics

import java.io.Serializable
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.Epic
import run.shepherd.android.herd.HerdData
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** An epic is the issue [parent] of a repository. */
data class EpicKey(val repo: String, val parent: Long) : Serializable

val Epic.key: EpicKey
    get() = EpicKey(repoPath, parentIssueNumber)

val CompletedEpic.key: EpicKey
    get() = EpicKey(repoPath, parentIssueNumber)

/** What is known of one epic. */
data class EpicEntry(
    /** Stays when a later read fails. */
    val epic: Epic? = null,
    /** Why the last read failed. */
    val problem: ServerProblem? = null,
    /** The number of the last read that came through ([EpicDirectory.reads]). */
    val read: Long = 0,
)

/**
 * The epics the session list and the open epic need, as the server last described them.
 *
 * A change the server announces and its answer to a change of ours beat a read that was already under way.
 * Used on the main thread; [entries] may be collected anywhere.
 */
class EpicDirectory(
    private val server: EpicServer,
    feed: Flow<FeedState>,
    private val scope: CoroutineScope,
    private val now: () -> Long,
) {
    private val mutableEntries = MutableStateFlow(emptyMap<EpicKey, EpicEntry>())
    val entries: StateFlow<Map<EpicKey, EpicEntry>> = mutableEntries.asStateFlow()

    /** How many reads were started so far. */
    var reads = 0L
        private set

    private class Reading(val job: Job) {
        /** Something newer came in. */
        var beaten = false
        var again = false
    }

    private val reading = mutableMapOf<EpicKey, Reading>()
    private var state = FeedState()
    private var listed = emptyMap<EpicKey, Set<Any>>()
    /** How often each epic is open on a screen. */
    private val open = mutableMapOf<EpicKey, Int>()

    init {
        scope.launch { feed.collect(::follow) }
    }

    private fun follow(next: FeedState) {
        val before = state
        val members = listed
        state = next
        listed = if (next.herd === before.herd) members else wanted(next.herd, now())
        for ((key, epic) in next.herd.announcedEpics)
            if (before.herd.announcedEpics[key] !== epic && (key in listed || key in open)) install(epic)
        mutableEntries.update { known -> known.filterKeys { it in listed || it in open } }
        if (!next.live) return
        val all = !before.live || (next.refreshing && !before.refreshing)
        for (key in listed.keys + open.keys) if (all || (key in listed && members[key] != listed[key])) read(key)
    }

    fun open(key: EpicKey) {
        open[key] = (open[key] ?: 0) + 1
        read(key)
    }

    fun close(key: EpicKey) {
        val left = (open[key] ?: return) - 1
        if (left > 0) open[key] = left else open -= key
    }

    /** The server's answer to a change. */
    fun install(epic: Epic) {
        reading[epic.key]?.beaten = true
        put(epic.key) { it.copy(epic = epic, problem = null) }
    }

    /** One read at a time; what is asked for meanwhile is read once more after it. */
    fun read(key: EpicKey): Job {
        reading[key]?.let {
            it.again = true
            return it.job
        }
        lateinit var mine: Reading
        val job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                do {
                    mine.again = false
                    readOnce(key, mine)
                } while (mine.again)
            } finally {
                reading -= key
            }
        }
        mine = Reading(job)
        reading[key] = mine
        job.start()
        return job
    }

    private suspend fun readOnce(key: EpicKey, reading: Reading) {
        reading.beaten = false
        val number = ++reads
        try {
            val epic = server.epic(key)
            put(key) { it.copy(epic = if (reading.beaten) it.epic else epic, problem = null, read = number) }
        } catch (e: ServerProblemException) {
            put(key) { it.copy(problem = e.problem) }
        }
    }

    private fun put(key: EpicKey, change: (EpicEntry) -> EpicEntry) =
        mutableEntries.update { it + (key to change(it[key] ?: EpicEntry())) }

    private companion object {
        /**
         * The epics of the listed sessions and those that lead their repository. With each comes what its
         * sessions are at: when that changes, the epic has changed too.
         */
        fun wanted(herd: HerdData, now: Long): Map<EpicKey, Set<Any>> {
            val members =
                herd.sessions
                    .groupBy { session -> session.epicParent?.let { EpicKey(session.repoPath, it) } }
                    .mapNotNull { (key, sessions) ->
                        key?.let { it to sessions.map { s -> Triple(s.id, herd.stage(s, now), herd.git[s.id]?.number) }.toSet() }
                    }
                    .toMap()
            val leading = herd.drain.orEmpty().values.mapNotNull { drain -> drain.epicParent?.let { EpicKey(drain.repoPath, it) } }
            return leading.associateWith { emptySet<Any>() } + members
        }
    }
}
