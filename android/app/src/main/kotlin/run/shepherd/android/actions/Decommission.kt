package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.ComposeLeftovers
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.WorktreeStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.MergeStep
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** What happens to the open pull request when its session ends. */
enum class PrChoice { Keep, Merge, Close }

/** What ending the session would cut off or lose. */
enum class Unfinished { Working, Waiting, Uncommitted, Unmerged }

/** What couldn't be read, so nothing can be said about it. */
enum class Unchecked { PullRequest, Worktree }

/** The pull request as just read. */
sealed interface PrRead {
    data object Failed : PrRead

    /** [git] is null when the repository has no pull requests. */
    data class Read(val git: GitState?) : PrRead
}

/** Everything about the session that was read just before it ends. */
data class EndFacts(
    /** Null when they couldn't be read. */
    val leftovers: ComposeLeftovers?,
    val pr: PrRead,
    /** Null when it couldn't be read. */
    val worktree: WorktreeStatus?,
) {
    val git: GitState?
        get() = (pr as? PrRead.Read)?.git

    /** A process that wasn't detected may survive the session. */
    val processesUnknown: Boolean
        get() = leftovers?.probesUnavailable ?: true

    /** Null when that can't be told. */
    private val unmerged: Boolean?
        get() {
            val ahead = worktree?.aheadOfBase ?: return null
            if (ahead == 0L) return false
            val git = if (pr is PrRead.Read) pr.git else return null
            // After a merge the branch may have gone on.
            val head = worktree.headSha
            return !(git?.state == PrState.merged && head != null && git.headSha == head)
        }

    fun unfinished(at: ActionSituation): List<Unfinished> = buildList {
        if (at.shown == SessionStatus.running) add(Unfinished.Working)
        else if (at.session.status == SessionStatus.blocked) add(Unfinished.Waiting)
        if (worktree?.dirty == true) add(Unfinished.Uncommitted)
        if (unmerged == true) add(Unfinished.Unmerged)
    }

    fun unchecked(at: ActionSituation): List<Unchecked> = buildList {
        if (pr == PrRead.Failed) add(Unchecked.PullRequest)
        // Without a worktree of its own the session takes none with it.
        if (at.session.isolated && (worktree?.dirty == null || worktree.aheadOfBase == null)) add(Unchecked.Worktree)
    }

    /** Ending the session cuts off and loses nothing. Whatever isn't known counts against it. */
    fun nothingAtStake(at: ActionSituation): Boolean =
        (at.session.status == SessionStatus.idle || at.session.status == SessionStatus.done) &&
            worktree?.dirty == false &&
            unmerged == false &&
            pr is PrRead.Read &&
            git?.state != PrState.`open` &&
            leftovers?.leftovers?.isEmpty() == true &&
            !processesUnknown
}

/** Ends one session, after what happens to its pull request (`IOSDecommissionSheet.swift`). */
class Decommission(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    private val onEnded: () -> Unit,
) {
    /** Null while they are being read. */
    var facts by mutableStateOf<EndFacts?>(null)
        private set

    /** The processes that end with the session. */
    var reap by mutableStateOf<Set<String>>(emptySet())
        private set

    /** The pull request is merged or closed; only the session is left to end. */
    var settled by mutableStateOf(false)
        private set

    private var merging by mutableStateOf(false)

    /** False for a moment after the choices appear, so that a tap meant for something else ends nothing. */
    var armed by mutableStateOf(false)
        private set

    /** Reading again after a failed read. */
    var reading by mutableStateOf(false)
        private set

    private var arming: Job? = null

    /** The forge has taken the merge and isn't done. */
    val stillMerging: Boolean
        get() = !settled && (merging || (facts?.git?.state == PrState.`open` && facts?.git?.inMergeQueue == true))

    /** The open pull request there is something to decide about. */
    val pullRequest: GitState?
        get() = facts?.git?.takeIf { !settled && it.state == PrState.`open` && it.number != null }

    val choices: List<PrChoice>
        get() =
            when {
                facts == null -> emptyList()
                pullRequest == null || stillMerging -> listOf(PrChoice.Keep)
                MergeConfirmations.available(pullRequest) -> PrChoice.entries
                else -> listOf(PrChoice.Keep, PrChoice.Close)
            }

    /** Forgets what was read when the screen that shows it goes away: it may be out of date by the next time. */
    fun leave() = reset()

    private fun reset() {
        arming?.cancel()
        facts = null
        reap = emptySet()
        settled = false
        merging = false
        armed = false
        reading = false
    }

    /** Opens the sheet, which says what ends and asks. */
    fun ask() {
        if (lane.ready(SessionAction.End) == null) return
        reset()
        lane.open(ActionSheet.End)
        read()
    }

    /** Reads what the sheet shows, again if that failed. */
    fun read() {
        if (reading) return
        reading = true
        // New choices need a new moment before they can be confirmed.
        arming?.cancel()
        armed = false
        arming =
            lane.scope.launch {
                present(probe())
                reading = false
                arm()
            }
    }

    private fun present(found: EndFacts) {
        facts = found
        reap = reap intersect found.leftovers?.leftovers.orEmpty().mapTo(mutableSetOf()) { it.key }
    }

    private suspend fun arm() {
        delay(ARMING_MS)
        armed = true
    }

    private fun rearm() {
        arming?.cancel()
        armed = false
        arming = lane.scope.launch { arm() }
    }

    private suspend fun probe(): EndFacts = coroutineScope {
        val leftovers = async { orNull { server.leftovers(id) } }
        val worktree = async { orNull { server.worktree(id) } }
        EndFacts(pr = readPr(), leftovers = leftovers.await(), worktree = worktree.await())
    }

    private suspend fun readPr(): PrRead =
        try {
            PrRead.Read(server.git(id))
        } catch (_: ServerProblemException) {
            PrRead.Failed
        }

    /** The hold is the confirmation, unless something is at stake: then nothing ends and the sheet asks. */
    fun held() {
        if (lane.ready(SessionAction.End) == null) return
        reset()
        val visit = lane.visit
        lane.run {
            val found = probe()
            // What the session does may have changed meanwhile.
            val now = lane.current() ?: return@run
            if (now.live && found.nothingAtStake(now)) archive(null)
            // Nobody is there to ask any more.
            else if (visit != lane.visit) lane.warn(words(R.string.android_end_not_held))
            else {
                present(found)
                lane.sheet = ActionSheet.End
                rearm()
            }
        }
    }

    fun select(key: String, selected: Boolean) {
        if (!lane.busy) reap = if (selected) reap + key else reap - key
    }

    fun canConfirm(choice: PrChoice): Boolean =
        armed && !reading && choice in choices && lane.ready(SessionAction.End) != null

    fun confirm(choice: PrChoice) {
        if (!canConfirm(choice)) return
        val git = pullRequest
        val keys = reap.sorted().ifEmpty { null }
        lane.run {
            val goesOn =
                when (choice) {
                    PrChoice.Keep -> true
                    PrChoice.Close -> settle(server.close(id))
                    PrChoice.Merge -> git != null && merge(git)
                }
            if (goesOn) archive(keys)
        }
    }

    private suspend fun merge(git: GitState): Boolean {
        val result = server.merge(id, MergeConfirmations.payload(git))
        val step = (result as? Written.Done)?.value
        // Whatever the server said, the merge may have gone through.
        if (step is MergeStep.Unclear) return settle(Written.Lost)
        if (step != MergeStep.InProgress) return settle(result)
        merging = true
        // Says so itself, and leaves the session alone.
        readPrAgain()
        return false
    }

    /** Whether the pull request is done with and the session can end. */
    private suspend fun settle(result: Written<*>): Boolean {
        if (result is Written.Done) {
            settled = true
            return true
        }
        lane.take(result, ::failed) { failed(Words.Plain(it.reason)) }
        val code = (result as? Written.Refused)?.code
        if (code == "pr_already_merged" || code == "pr_already_closed") settled = true
        readPrAgain()
        return false
    }

    /** The step may have landed all the same, and a refused one would be refused again. */
    private suspend fun readPrAgain() {
        armed = false
        val pr = readPr()
        facts = facts?.copy(pr = pr)
        val state = (pr as? PrRead.Read)?.git?.state
        if (state == PrState.merged || state == PrState.closed) settled = true
        // That it is settled is what matters now, not how the answer got lost.
        if (settled) lane.feedback = null
        rearm()
        // Without the sheet that would say so.
        if (lane.sheet != ActionSheet.End) {
            if (settled) lane.warn(words(R.string.android_end_pr_settled))
            else if (stillMerging) lane.warn(words(R.string.android_end_still_merging))
        }
    }

    private suspend fun archive(keys: List<String>?) {
        lane.take(server.archive(id, keys), ::failed) { failed(Words.Plain(it.reason)) } ?: return
        lane.sheet = null
        onEnded()
    }

    private fun failed(reason: Words) = words(R.string.native_archive_failed, reason)

    private suspend fun <T> orNull(read: suspend () -> T): T? =
        try {
            read()
        } catch (_: ServerProblemException) {
            null
        }

    private companion object {
        const val ARMING_MS = 350L
    }
}
