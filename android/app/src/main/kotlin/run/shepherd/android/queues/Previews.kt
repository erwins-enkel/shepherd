package run.shepherd.android.queues

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.DependabotCommandBody.Command
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.herd.words
import run.shepherd.android.server.PrMergeAnswer
import run.shepherd.android.server.QueueServer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written
import run.shepherd.android.task.Repositories

/** The issue the operator looks at, with its text. Used on the main thread. */
class IssuePreview(private val server: QueueServer, private val scope: CoroutineScope) {
    var item by mutableStateOf<UpNextItem?>(null)
        private set

    /** Null until it was read. */
    var body by mutableStateOf<String?>(null)
        private set

    var failed by mutableStateOf(false)
        private set

    private var reading: Job? = null

    fun open(item: UpNextItem) {
        close()
        this.item = item
        read()
    }

    fun read() {
        val item = item ?: return
        reading?.cancel()
        failed = false
        reading =
            scope.launch {
                try {
                    body = server.issueBody(item.repoPath, item.number)
                } catch (_: ServerProblemException) {
                    failed = true
                }
            }
    }

    fun close() {
        reading?.cancel()
        item = null
        body = null
        failed = false
    }
}

/** A held task being changed, with the branches its repository has. Used on the main thread. */
class HeldEdit(entry: HeldQueueEntry, private val server: QueueServer, private val scope: CoroutineScope) {
    /** What the changes are based on. */
    var entry by mutableStateOf(entry)
        private set

    var draft by mutableStateOf(HeldRules.draft(entry.input))
        private set

    /** Null until they were read. */
    var branches by mutableStateOf<BranchListing?>(null)
        private set

    var branchesFailed by mutableStateOf(false)
        private set

    private var reading: Job? = null

    init {
        readBranches()
    }

    fun change(to: HeldDraft) {
        draft = to
    }

    val changed: Boolean
        get() = draft != HeldRules.draft(entry.input)

    /** What the task was before something was changed both here and elsewhere. */
    private var contested: HeldDraft? = null

    /** Saving replaces something that was changed elsewhere meanwhile. */
    val replaces: Boolean
        get() = contested?.let { draft.collides(HeldRules.draft(entry.input), it) } == true

    /** Takes over what was changed elsewhere, but not over what was typed here. Returns whether the two collide. */
    fun follow(now: HeldQueueEntry): Boolean {
        val base = HeldRules.draft(entry.input)
        val next = HeldRules.draft(now.input)
        val collides = draft.collides(next, base)
        val repo = draft.repo
        draft = draft.onto(next, base)
        entry = now
        if (collides && contested == null) contested = base
        if (draft.repo != repo) readBranches()
        return collides
    }

    /** In another repository the task starts from that one's default branch. The same one may be written in two ways. */
    fun pick(repo: Repo) {
        val own = entry.input.repoPath
        val path = if (own == repo.path || own == repo.realPath) own else repo.path
        if (path == draft.repo) return
        draft = draft.copy(repo = path, branch = entry.input.baseBranch.takeIf { path == own }.orEmpty())
        readBranches()
    }

    fun readBranches() {
        reading?.cancel()
        branches = null
        branchesFailed = false
        reading =
            scope.launch {
                try {
                    val read = server.branches(draft.repo)
                    branches = read
                    if (draft.branch.isBlank()) draft = draft.copy(branch = Repositories.baseBranch(read))
                } catch (_: ServerProblemException) {
                    branchesFailed = true
                }
            }
    }
}

/** The recap the operator reads, with everything in it. Used on the main thread. */
class RecapPreview(private val source: suspend (id: String) -> Recap?, private val scope: CoroutineScope) {
    private var id: String? = null

    /** Null when there is none, or until it was read. */
    var recap by mutableStateOf<Recap?>(null)
        private set

    var loaded by mutableStateOf(false)
        private set

    var problem by mutableStateOf<ServerProblem?>(null)
        private set

    /** The answer was older than what the list says, so it isn't shown. */
    var outdated by mutableStateOf(false)
        private set

    private var reading: Job? = null

    /** Also when it changed. What is shown stays until the answer comes. [since]: when the recap in the list was written. */
    fun read(id: String, since: Long? = null) {
        if (id != this.id) {
            this.id = id
            recap = null
            loaded = false
        }
        problem = null
        outdated = false
        reading?.cancel()
        reading =
            scope.launch {
                try {
                    val answer = source(id)
                    if (since != null && (answer == null || answer.updatedAt < since)) outdated = true
                    else {
                        recap = answer
                        loaded = true
                    }
                } catch (e: ServerProblemException) {
                    problem = e.problem
                }
            }
    }
}

/**
 * The pull request the operator looks at, and what they do about it (`IOSUpNextPrs.swift`).
 *
 * What is merged is what was on the screen: it is read from the forge when it opens and again right before
 * the merge, and the server gets the revision that was shown. Used on the main thread.
 */
class PrPreview(
    private val server: QueueServer,
    private val lane: ActionLane,
    private val live: () -> Boolean,
    private val scope: CoroutineScope,
    /** It no longer waits for the operator. The session is the one that works on it now. */
    private val onActed: suspend (UpNextPr, Session?) -> Unit,
) {
    enum class Check {
        Running,

        /** What is shown is how it is. */
        Current,

        /** The server can't read a single one; what is shown is what it had listed. */
        AsListed,
        Failed,

        /** It no longer waits for the operator. */
        Gone,
    }

    /** What the operator is about to confirm. */
    data class Question(val headSha: String?, val baseRefName: String?, val gate: MergeResponsibility? = null) {
        /** Taken over from someone else. */
        val takeover: Boolean
            get() = gate?.handoff != null || gate?.reviewBlockBy != null
    }

    var pr by mutableStateOf<UpNextPr?>(null)
        private set

    var check by mutableStateOf(Check.Running)
        private set

    /** Null until it was read. */
    var body by mutableStateOf<String?>(null)
        private set

    var bodyFailed by mutableStateOf(false)
        private set

    var question by mutableStateOf<Question?>(null)
        private set

    /** False for a moment after the question appears, so that a tap meant for something else merges nothing. */
    private var armed by mutableStateOf(false)

    /** Null is the server's own choice. */
    var method by mutableStateOf<MergeMethod?>(null)
    var deleteBranch by mutableStateOf(true)

    /** Those Dependabot was already asked to rebase. */
    private var rebased by mutableStateOf(emptySet<String>())

    private var checking: Job? = null
    private var reading: Job? = null
    private var arming: Job? = null

    fun open(pr: UpNextPr) {
        close()
        // What became of the last one isn't about this one.
        if (!lane.busy) lane.feedback = null
        this.pr = pr
        check()
        readBody()
    }

    /** What is being sent can't be taken back, so it stays until there is an answer. */
    fun dismiss() {
        if (!lane.busy) close()
    }

    /** Also when something is on its way; its outcome then shows in the list. */
    fun close() {
        checking?.cancel()
        reading?.cancel()
        withdraw()
        pr = null
        body = null
        bodyFailed = false
    }

    fun check() {
        val shown = pr ?: return
        checking?.cancel()
        withdraw()
        check = Check.Running
        checking =
            scope.launch {
                check =
                    try {
                        val now = server.syncPr(shown.repoPath, shown.number)?.let(UpNextPrRules::readable)
                        if (now == null) Check.Gone
                        else {
                            pr = now
                            Check.Current
                        }
                    } catch (e: ServerProblemException) {
                        if (e.problem == UNSUPPORTED) Check.AsListed else Check.Failed
                    }
            }
    }

    fun readBody() {
        val shown = pr ?: return
        reading?.cancel()
        bodyFailed = false
        reading =
            scope.launch {
                try {
                    body = server.prBody(shown.repoPath, shown.number)
                } catch (_: ServerProblemException) {
                    bodyFailed = true
                }
            }
    }

    /** Something can be started for it. The server checks for itself whether that is still right. */
    val free: Boolean
        get() = pr != null && live() && !lane.busy && check != Check.Running && check != Check.Gone

    val canMerge: Boolean
        get() = free && check != Check.Failed && pr?.let(UpNextPrRules::mergeLock) == null

    val canRebase: Boolean
        get() = free && pr?.let { UpNextPrRules.key(it) in rebased } == false

    fun fix() {
        val shown = pr ?: return
        if (!free) return
        lane.run {
            val session =
                lane.take(server.fixPr(shown.repoPath, shown.number)) {
                    when (it.code) {
                        "head_not_in_repo" -> words(R.string.upnext_pr_fix_fork, shown.number)
                        "pr_in_flight" -> words(R.string.upnext_pr_fix_in_flight, shown.number)
                        else -> words(R.string.upnext_pr_fix_failed, shown.number)
                    }
                } ?: return@run
            onActed(shown, session)
            closeIf(shown)
        }
    }

    fun rebase() {
        val shown = pr ?: return
        if (!canRebase) return
        lane.run {
            lane.take(server.rebasePr(shown.repoPath, shown.number)) { words(R.string.native_actions_failed, it.reason) }
                ?: return@run
            rebased = rebased + UpNextPrRules.key(shown)
            lane.done(words(R.string.native_ios_upnext_pr_rebase_requested, shown.number))
        }
    }

    /** Once the operator confirmed it. An ignore has Dependabot close the pull request, so that leaves the list. */
    fun command(command: Command, dependency: String?) {
        val shown = pr ?: return
        if (!free || shown.kind != PrKind.dependabot) return
        lane.run {
            lane.take(server.commandPr(shown.repoPath, shown.number, command, dependency)) {
                words(R.string.depcmd_failed, shown.number)
            } ?: return@run
            if (command == Command.recreate) return@run lane.done(words(R.string.depcmd_recreate_asked, shown.number))
            onActed(shown, null)
            lane.done(words(R.string.depcmd_ignore_asked, shown.number))
            closeIf(shown)
        }
    }

    // The merge.

    fun ask() {
        val shown = pr ?: return
        if (!canMerge) return
        lane.feedback = null
        method = null
        deleteBranch = true
        put(Question(shown.headSha, shown.baseRefName))
    }

    private fun put(question: Question) {
        this.question = question
        armed = false
        arming?.cancel()
        arming =
            scope.launch {
                delay(ARMING_MS)
                armed = true
            }
    }

    fun withdraw() {
        arming?.cancel()
        armed = false
        question = null
    }

    val canConfirm: Boolean
        get() = question != null && armed && canMerge

    fun confirm() {
        val shown = pr
        val asked = question
        if (shown == null || asked == null || !canConfirm) return
        val method = method
        val deleteBranch = deleteBranch
        // A confirmation counts once, whatever comes of it.
        armed = false
        lane.run {
            if (!stillAsShown(shown)) return@run
            val confirmed = MergeConfirmations.payload(asked.headSha, asked.baseRefName, asked.gate)
            val answer =
                lane.take(server.mergePr(shown.repoPath, shown.number, confirmed, method, deleteBranch)) { refused(it) }
            when (answer) {
                null -> withdrawFrom(shown)
                PrMergeAnswer.Merged -> {
                    onActed(shown, null)
                    lane.done(words(R.string.prbadge_merged_toast, shown.number))
                    closeIf(shown)
                }
                PrMergeAnswer.InProgress -> {
                    onActed(shown, null)
                    lane.warn(words(R.string.android_merge_in_progress))
                    closeIf(shown)
                }
                is PrMergeAnswer.Asks -> askAgain(shown, answer)
                is PrMergeAnswer.Unclear -> settle(shown, answer.reason)
            }
        }
    }

    /** The server doesn't look at the checks, so the last look at them is here. */
    private suspend fun stillAsShown(shown: UpNextPr): Boolean {
        if (check == Check.AsListed) return true
        val now =
            try {
                server.syncPr(shown.repoPath, shown.number)?.let(UpNextPrRules::readable)
            } catch (_: ServerProblemException) {
                withdrawFrom(shown)
                lane.fail(words(R.string.android_next_pr_unchecked))
                return false
            }
        if (now != null && !changed(shown, now)) return true
        withdrawFrom(shown)
        show(shown, now)
        lane.fail(words(R.string.android_merge_changed))
        lane.refresh()
        return false
    }

    private fun changed(shown: UpNextPr, now: UpNextPr): Boolean =
        now.headSha != shown.headSha ||
            now.baseRefName != shown.baseRefName ||
            now.action != shown.action ||
            UpNextPrRules.mergeLock(now) != null

    /** It is someone else's turn. What the server says now is what the operator confirms next. */
    private fun askAgain(shown: UpNextPr, answer: PrMergeAnswer.Asks) {
        val (_, _, gate, head, base) = answer.refusal
        when {
            head != shown.headSha || base != shown.baseRefName || gate == null -> {
                withdrawFrom(shown)
                lane.fail(words(R.string.android_merge_changed))
                lane.refresh()
                if (isShown(shown)) check()
            }
            gate.handoff == PrHandoff.unknown_default_open_api -> {
                withdrawFrom(shown)
                lane.fail(words(R.string.android_merge_unknown_gate))
            }
            else -> {
                if (isShown(shown)) put(Question(head, base, gate))
                lane.warn(words(R.string.mergeconfirm_required))
            }
        }
    }

    /** It may have gone through all the same: whether it still waits says more. */
    private suspend fun settle(shown: UpNextPr, reason: String) {
        withdrawFrom(shown)
        val now =
            try {
                server.syncPr(shown.repoPath, shown.number)?.let(UpNextPrRules::readable)
            } catch (_: ServerProblemException) {
                lane.warn(words(R.string.android_plan_unconfirmed))
                return lane.refresh()
            }
        show(shown, now)
        if (now == null) lane.warn(words(R.string.android_plan_unconfirmed))
        else lane.fail(words(R.string.mergeconfirm_failed, reason))
        lane.refresh()
    }

    private fun refused(refusal: Written.Refused) =
        when (refusal.code) {
            "base_already_merged" -> words(R.string.gitrail_merge_failed_base_merged)
            "stack_untested" -> words(R.string.gitrail_merge_failed_stack_untested)
            "merge_not_ready" -> words(R.string.gitrail_merge_failed_not_ready)
            else -> words(R.string.mergeconfirm_failed, refusal.reason)
        }

    // The operator may have gone on to another one meanwhile.

    private fun isShown(pr: UpNextPr): Boolean = this.pr?.let(UpNextPrRules::key) == UpNextPrRules.key(pr)

    fun closeIf(shown: UpNextPr) {
        if (isShown(shown)) close()
    }

    private fun withdrawFrom(shown: UpNextPr) {
        if (isShown(shown)) withdraw()
    }

    private fun show(shown: UpNextPr, now: UpNextPr?) {
        if (!isShown(shown)) return
        if (now == null) check = Check.Gone else pr = now
    }

    private companion object {
        /** As on the iPhone. */
        const val ARMING_MS = 350L

        /** What a server answers that can't read single pull requests, or may not ask the forge right now. */
        val UNSUPPORTED = ServerProblem.ServerFailure(503)
    }
}
