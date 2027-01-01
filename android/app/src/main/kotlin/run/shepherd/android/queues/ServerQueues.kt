package run.shepherd.android.queues

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.words
import run.shepherd.android.merge.ManualSteps
import run.shepherd.android.server.QueueServer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SessionFeed
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written

/**
 * What one server has beside its running sessions: what could start next, what it holds back, what is finished
 * and what is still owed after a merge (`QueuesModel.swift`).
 *
 * Only what is on the screen is read. Every change is sent once, and what comes of it is read from the server
 * instead of being assumed here. Used on the main thread.
 */
class ServerQueues(
    private val server: QueueServer,
    live: Flow<Boolean>,
    /** How often each kind of change was announced ([SessionFeed.news]). */
    news: Flow<Map<String, Long>>,
    /** Puts a session this phone started on the list. */
    private val list: suspend (Session) -> Unit,
    private val scope: CoroutineScope,
    usage: Flow<UsageLimits?> = flowOf(null),
) {
    /** Lets the server look for newer recommendations with the next read. */
    private var compute = false

    /** The value is null while the server has no recommendations yet. */
    val upNext =
        Shown<UpNextCachedSnapshot?>(scope, null) { etag ->
            val computing = compute
            compute = false
            try {
                server.upNext(computing, etag).also { if (it is Versioned.New) settleActed(it.value) }
            } catch (e: ServerProblemException) {
                if (computing && HerdLens.Next in showing) compute = true
                throw e
            }
        }
    val held = Shown(scope, emptyList<HeldQueueEntry>()) { Versioned.New(server.held(), null) }

    /** Which CLIs are ready, and how the operator wants them chosen. The value is null until it was read. */
    val launch = Shown<LaunchFacts?>(scope, null) { Versioned.New(server.launchFacts(), null) }

    private var limits by mutableStateOf<UsageLimits?>(null)

    val launching: Launch
        get() = Launch(launch.value, limits)

    /** Null on a server that has no such filter. */
    private val savedFilter = Shown<IssueFilterSettings?>(scope, null) { Versioned.New(server.filter(), null) }
    val finished = Shown(scope, emptyList<Session>()) { server.finished(it) }
    val recaps = Shown(scope, emptyMap<String, Recap>()) { Versioned.New(server.recaps(), null) }
    val owed = Shown(scope, emptyList<PostMergeSteps>()) { Versioned.New(server.owed(), null) }

    /** Every view shows how many pull requests are ready to be merged, and how many still owe steps. */
    private fun sources(lens: HerdLens): List<Shown<*>> =
        listOf(upNext, owed) +
            when (lens) {
                HerdLens.Next -> listOf(held, savedFilter, launch)
                HerdLens.Done -> listOf(finished, recaps)
                HerdLens.All,
                HerdLens.Ready,
                HerdLens.Open -> emptyList()
            }

    /** Which of them a change concerns. */
    private val changed =
        mapOf(
            SessionFeed.UP_NEXT_CHANGED to listOf(upNext),
            SessionFeed.HELD_CHANGED to listOf(held),
            SessionFeed.FILTER_CHANGED to listOf(savedFilter),
            SessionFeed.DIAGNOSTICS_CHANGED to listOf(launch),
            SessionFeed.STEPS_CHANGED to listOf(owed),
            SessionFeed.SESSION_ARCHIVED to listOf(finished, recaps),
            SessionFeed.SESSION_NEW to listOf(finished),
            SessionFeed.SESSION_RECAP to listOf(recaps),
        )

    /** How many screens show each of them: beside the finished sessions, one of them may be open. */
    private val showing = mutableMapOf<HerdLens, Int>()

    /** How many screens show only the filter. */
    private var showingFilter = 0

    private fun shown(): List<Shown<*>> =
        (showing.keys.flatMap(::sources) + listOf(savedFilter).filter { showingFilter > 0 }).distinct()

    /** Nothing is sent without a connection: what is on the screen may be out of date. */
    var live by mutableStateOf(false)
        private set

    /** The operator asked for fresh data and it isn't there yet. */
    var refreshing by mutableStateOf(false)
        private set

    init {
        scope.launch { usage.collect { limits = it } }
        scope.launch {
            live.distinctUntilChanged().collect { now ->
                // Changes may have been missed meanwhile.
                if (now && !this@ServerQueues.live) shown().forEach { it.read() }
                this@ServerQueues.live = now
            }
        }
        scope.launch {
            var seen: Map<String, Long>? = null
            news.collect { now ->
                val before = seen
                seen = now
                if (before == null) return@collect
                val names = now.filter { (name, count) -> before[name] != count }.keys
                val wanted = names.flatMap { changed[it].orEmpty() }.toSet()
                shown().filter { it in wanted }.forEach { it.read() }
            }
        }
    }

    /** A screen shows [lens] now. It calls [hide] when it goes. */
    fun show(lens: HerdLens) {
        showing[lens] = (showing[lens] ?: 0) + 1
        if (lens == HerdLens.Next) compute = true
        sources(lens).forEach { it.read() }
    }

    fun hide(lens: HerdLens) {
        val left = (showing[lens] ?: return) - 1
        if (left > 0) {
            showing[lens] = left
            return
        }
        showing -= lens
        if (lens == HerdLens.Open) onward = null
        if (lens == HerdLens.Next) compute = false
        (sources(lens) - shown().toSet()).forEach { it.rest() }
    }

    /** A screen uses the filter by itself. It calls [hideFilter] when it goes. */
    fun showFilter() {
        showingFilter++
        savedFilter.read()
    }

    fun hideFilter() {
        showingFilter--
        if (savedFilter !in shown()) savedFilter.rest()
    }

    /** What the operator asks for by pulling the list down. */
    fun refresh() {
        if (refreshing || showing.isEmpty()) return
        refreshing = true
        scope.launch {
            try {
                val problem = if (HerdLens.Next in showing) recompute() else null
                shown().map { it.read() }.forEach { it.join() }
                // The list could be read, but it isn't the fresh one that was asked for.
                problem?.let(upNext::fail)
            } finally {
                refreshing = false
            }
        }
    }

    /** Why it failed; null when it didn't. */
    private suspend fun recompute(): ServerProblem? =
        try {
            server.recompute()
            null
        } catch (e: ServerProblemException) {
            e.problem
        }

    // What was just acted on leaves the list before the server's next one is there.

    private val acted = mutableStateMapOf<String, Any>()

    fun hides(key: String): Boolean = key in acted

    private fun act(key: String) {
        val mark = Any()
        acted[key] = mark
        scope.launch {
            // If it is still listed then, it does wait for the operator.
            delay(HIDDEN_FOR)
            if (acted[key] === mark) acted -= key
        }
    }

    private fun settleActed(snapshot: UpNextCachedSnapshot?) {
        if (snapshot == null) return
        val issues = snapshot.sections.flatMap { it.items }.map(UpNextRules::key).toSet()
        acted.keys.retainAll(issues + snapshot.pullRequests.orEmpty().map(UpNextPrRules::key))
        selected = selected intersect issues
    }

    /** As the server has them, without those just acted on. */
    val recommendations: UpNextCachedSnapshot?
        get() {
            val all = upNext.value ?: return null
            if (acted.isEmpty()) return all
            return all.copy(
                sections =
                    all.sections.map { section ->
                        val items = section.items.filterNot { hides(UpNextRules.key(it)) }
                        section.copy(items = items, totalCount = section.totalCount - (section.items.size - items.size))
                    }
                    .filter { it.items.isNotEmpty() },
                pullRequests = all.pullRequests?.filterNot { hides(UpNextPrRules.key(it)) },
            )
        }

    /** How many pull requests can be merged right now; 0 too while that isn't known. */
    val readyPrs: Int
        get() = UpNextPrRules.readyCount(UpNextPrRules.known(recommendations))

    /** The repository of each row in [lens]. */
    fun repoPaths(lens: HerdLens): List<String> =
        when (lens) {
            HerdLens.Next ->
                held.value.map { it.repoPath } +
                    UpNextPrRules.known(recommendations).map { it.repoPath } +
                    recommendations?.sections.orEmpty().flatMap { it.items }.map { it.repoPath }
            HerdLens.Done -> finished.value.map { it.repoPath }
            HerdLens.Open -> records.map { it.repoPath }
            HerdLens.All,
            HerdLens.Ready -> emptyList()
        }

    // What could start next.

    private fun lane(vararg sources: Shown<*>) = ActionLane({ null }, { sources.forEach { it.read() } }, scope)

    val next = lane(upNext)

    /** The session the last action started; the screen offers to open it. */
    var started by mutableStateOf<String?>(null)

    /** The issues that are to start together, by their keys. What leaves the server's list leaves these too. */
    var selected by mutableStateOf(emptySet<String>())
        private set

    /** The selected issues as the server has them. */
    val picked: List<UpNextItem>
        get() = if (selected.isEmpty()) emptyList() else recommendations?.sections.orEmpty().flatMap { it.items }.filter { isSelected(it) }

    fun isSelected(item: UpNextItem): Boolean = UpNextRules.key(item) in selected

    fun toggle(item: UpNextItem) {
        val key = UpNextRules.key(item)
        selected = if (key in selected) selected - key else selected + key
    }

    fun deselect() {
        selected = emptySet()
    }

    /** Without a [choice] the server decides. [queue] lets them wait until fewer agents are working. */
    fun start(items: List<UpNextItem>, choice: StartChoice?, queue: Boolean = false) {
        if (items.isEmpty() || next.busy) return
        started = null
        if (!live) return next.fail(words(R.string.native_actions_failed, words(R.string.native_error_offline)))
        next.run {
            val answer = server.start(items, choice, queue)
            // They may have been started or held all the same.
            if (answer is Written.Lost) held.read()
            val result =
                next.take(answer) { refusal ->
                    items.singleOrNull()?.let { words(R.string.android_next_not_started, it.number, refusal.reason) }
                        ?: words(R.string.native_actions_failed, refusal.reason)
                } ?: return@run
            val outcome = StartRules.outcome(items, result)
            outcome.settled.forEach { act(UpNextRules.key(it)) }
            selected = selected - (outcome.settled + outcome.unclear).map(UpNextRules::key).toSet()
            if (issue.item in outcome.settled) issue.close()
            next.feedback = outcome.feedback
            started = outcome.sessions.singleOrNull()?.id
            if (result.held.isNotEmpty() || outcome.unclear.isNotEmpty()) held.read()
            if (outcome.unclear.isNotEmpty()) upNext.read()
            outcome.sessions.filter { it.host == null }.forEach { list(it) }
        }
    }

    /** Starts the open issue with [steer] instead of the usual prompt. */
    fun startWith(steer: ComposeSteer) {
        val item = issue.item ?: return
        val body = issue.body ?: return
        create(item.repoPath, null, { StartRules.steerRequest(item, body, steer, it) }) {
            act(UpNextRules.key(item))
            selected = selected - UpNextRules.key(item)
            if (issue.item == item) issue.close()
        }
    }

    private suspend fun begun(session: Session) {
        next.done(words(R.string.native_ios_upnext_pr_started, session.desig))
        started = session.id
        if (session.host == null) list(session)
    }

    val issue = IssuePreview(server, scope)

    fun open(item: UpNextItem) {
        started = null
        // What became of the last one isn't about this one.
        if (!next.busy) next.feedback = null
        issue.open(item)
    }

    val pullRequest =
        PrPreview(server, next, { this.live }, scope) { pr, session ->
            act(UpNextPrRules.key(pr))
            if (session != null) begun(session)
        }

    fun open(pr: UpNextPr) {
        started = null
        pullRequest.open(pr)
    }

    /** Starts a review of the open pull request, which goes on waiting for the operator. */
    fun review(prompt: String) {
        val pr = pullRequest.pr ?: return
        if (!pullRequest.free) return
        create(pr.repoPath, pr.baseRefName, { UpNextPrRules.reviewRequest(pr, it, prompt) }) { pullRequest.closeIf(pr) }
    }

    /** The merge train the operator is asked about. */
    var train by mutableStateOf<TrainPlan?>(null)
        private set

    fun askTrain(plan: TrainPlan) {
        if (!live || next.busy) return
        started = null
        next.feedback = null
        train = plan
    }

    /** What is being sent can't be taken back, so it stays until there is an answer. */
    fun dismissTrain() {
        if (!next.busy) train = null
    }

    fun startTrain(prompt: String) {
        val plan = train ?: return
        create(plan.repoPath, plan.prs.first().baseRefName, { UpNextPrRules.trainRequest(plan, it, prompt) }) { train = null }
    }

    /** From [base], or the repository's default. [settled]: the server has the task, running or held. */
    private fun create(repo: String, base: String?, request: (String) -> CreateSessionRequest, settled: () -> Unit) {
        if (!live || next.busy) return
        started = null
        next.run {
            val branch =
                try {
                    base ?: server.defaultBranch(repo)
                } catch (e: ServerProblemException) {
                    return@run next.fail(words(R.string.native_actions_failed, reason(e.problem)))
                }
            val failed = { refusal: Written.Refused -> words(R.string.native_actions_failed, refusal.reason) }
            when (val result = next.take(server.create(request(branch)), refused = failed) ?: return@run) {
                is CreateSessionResult.Created -> {
                    settled()
                    begun(result.session)
                }
                is CreateSessionResult.Held -> {
                    settled()
                    next.warn(words(R.string.android_newtask_held))
                    held.read()
                }
            }
        }
    }

    private fun reason(problem: ServerProblem) =
        when (problem) {
            ServerProblem.Unreachable -> words(R.string.native_error_offline)
            ServerProblem.NotShepherd -> words(R.string.settings_machines_hint_not_shepherd)
            is ServerProblem.ServerFailure -> words(R.string.native_error_server_failure_generic, problem.status)
        }

    // What the server holds back.

    val holding = lane(held)

    fun spawn(entry: HeldQueueEntry) {
        if (!live) return
        holding.run {
            val session = holding.take(server.spawnHeld(entry.id)) { words(R.string.topbar_held_spawn_failed) } ?: return@run
            holding.done(words(R.string.native_ios_upnext_pr_started, session.desig))
            if (session.host == null) list(session)
            held.read()
        }
    }

    fun discard(entry: HeldQueueEntry) {
        if (!live) return
        holding.run {
            holding.take(server.discardHeld(entry.id)) { words(R.string.topbar_held_discard_failed) } ?: return@run
            held.read()
        }
    }

    /** The held task being changed. What was typed stays until it is saved or given up. */
    var editing by mutableStateOf<HeldEdit?>(null)
        private set

    private var setAside: HeldEdit? = null

    fun edit(entry: HeldQueueEntry) {
        if (holding.busy) return
        holding.feedback = null
        val before = setAside?.takeIf { it.entry.id == entry.id }
        before?.follow(entry)
        if (before?.replaces == true) holding.warn(words(R.string.android_held_changed))
        editing = before ?: HeldEdit(entry, server, scope)
        setAside = null
    }

    /** Closes the sheet, and keeps what was typed for when the same task is opened again. */
    fun leaveEdit() {
        if (holding.busy) return
        setAside = editing?.takeIf { it.changed }
        editing = null
    }

    fun giveUpEdit() {
        if (!holding.busy) editing = null
    }

    fun saveEdit() {
        val edit = editing ?: return
        if (!live || holding.busy || !HeldRules.canSave(edit.draft)) return
        // It may have been changed elsewhere meanwhile. What the operator doesn't know of isn't overwritten.
        val now = held.value.firstOrNull { it.id == edit.entry.id } ?: edit.entry
        if (edit.follow(now)) {
            holding.warn(words(R.string.android_held_changed))
            return
        }
        holding.run {
            val failed = { refusal: Written.Refused -> words(R.string.native_actions_failed, refusal.reason) }
            val saved =
                holding.take(server.updateHeld(edit.entry.id, HeldRules.editRequest(now.input, edit.draft)), refused = failed)
                    ?: return@run
            editing = null
            if (!saved) holding.warn(words(R.string.android_held_gone))
            held.read()
        }
    }

    // The filter.

    val filtering = lane(savedFilter)

    /** Shown while it is being saved. */
    private var wantedFilter by mutableStateOf<IssueFilterSettings?>(null)

    val filter: IssueFilterSettings?
        get() = wantedFilter ?: savedFilter.value

    /** Nothing was heard of it yet, neither the filter nor a problem. */
    val filterLoading: Boolean
        get() = !savedFilter.loaded && savedFilter.problem == null

    /** It couldn't be read, so it isn't known what it hides. */
    val filterUnread: Boolean
        get() = !savedFilter.loaded && savedFilter.problem != null

    fun filter(to: IssueFilterSettings) {
        val from = savedFilter.value ?: return
        if (!live || filtering.busy || to == from) return
        wantedFilter = to
        filtering.run {
            try {
                val saved = server.saveFilter(IssueFilterRules.patch(from, to))
                filtering.take(saved) { words(R.string.upnext_filter_save_failed) }
                if (saved is Written.Done) savedFilter.take(saved.value ?: to)
            } finally {
                wantedFilter = null
            }
        }
    }

    // What is finished.

    val recap = RecapPreview(server::recap, scope)

    val restoring = lane(finished)

    /** The session [restoring] is about. */
    var restored by mutableStateOf<String?>(null)
        private set

    fun restore(session: Session) {
        if (!live || restoring.busy) return
        restored = session.id
        restoring.run {
            val back =
                restoring.take(server.restore(session.id)) { words(DoneRules.restoreFailure(it.code)) } ?: return@run
            restoring.done(words(R.string.restore_done, back.desig))
            list(back)
            finished.read()
        }
    }

    // What is still owed.

    /** Those with something left to do. */
    val records: List<PostMergeSteps>
        get() = owed.value.filter { ManualSteps.owed(it) != null }

    val settling = lane(owed)

    fun tick(record: PostMergeSteps, step: String, done: Boolean) = settle { server.tickStep(record.sessionId, step, done) }

    fun dismiss(record: PostMergeSteps) = settle { server.dismissSteps(record.sessionId) }

    /** The record whose card says what became of the last action; null when the list does. */
    var handled by mutableStateOf<String?>(null)
        private set

    /** The session that got its steps. */
    var handedOff by mutableStateOf<String?>(null)
        private set

    /** The sessions that couldn't be brought back. */
    var lost by mutableStateOf(emptySet<String>())
        private set

    /** Where the last action leads. The screen takes it from here. */
    var onward by mutableStateOf<OwedWay?>(null)
        private set

    fun wentOn() {
        onward = null
    }

    private fun handle(record: PostMergeSteps, work: suspend () -> Unit) {
        if (!live || settling.busy) return
        handled = record.sessionId
        handedOff = null
        settling.run(work)
    }

    /** Has the session's agent do what is still open. An [archived] one is brought back first. */
    fun handOff(record: PostMergeSteps, archived: Boolean) = handle(record) {
        val id = record.sessionId
        if (archived) {
            val back = server.restore(id)
            // Under way or already back, it isn't lost.
            if (back is Written.Refused && back.code !in setOf("in_progress", "not_archived")) lost = lost + id
            list(settling.take(back) { words(DoneRules.restoreFailure(it.code)) } ?: return@handle)
            lost = lost - id
        }
        val unreached = words(R.string.owed_handoff_failed, record.desig)
        settling.take(server.handOff(id), offline = { if (archived) unreached else words(R.string.native_actions_failed, it) }) { refusal ->
            when (refusal.code) {
                "nothing_open" -> words(R.string.owed_frozen_cleared_note)
                "reply_pasted_not_submitted" -> words(R.string.android_owed_pasted, record.desig)
                else -> unreached
            }
        } ?: return@handle
        handedOff = id
        settling.done(words(R.string.android_owed_sent, record.desig))
    }

    /** Prepares a task of its own for what is still open. */
    fun newTask(record: PostMergeSteps) = handle(record) {
        val answer = server.owedPrompt(record.sessionId)
        when {
            answer is Written.Done -> if (HerdLens.Open in showing) onward = OwedWay.NewTask(OwedRules.task(record, answer.value))
            answer is Written.Refused && answer.code == "nothing_open" -> {
                settling.fail(words(R.string.owed_frozen_cleared_note))
                owed.read()
            }
            else -> settling.fail(words(R.string.owed_new_task_failed))
        }
    }

    fun openDone(record: PostMergeSteps) = handle(record) {
        finished.read().join()
        if (finished.value.none { it.id == record.sessionId }) settling.fail(words(R.string.owed_open_done_failed, record.desig))
        else if (HerdLens.Open in showing) onward = OwedWay.Finished(record.sessionId)
    }

    private fun settle(write: suspend () -> Written<Unit>) {
        if (!live) return
        handled = null
        settling.run {
            settling.take(write()) { words(R.string.native_actions_failed, it.reason) } ?: return@run
            owed.read().join()
        }
    }

    private companion object {
        /** As in the web app. */
        val HIDDEN_FOR = 2.minutes
    }
}

/**
 * How many merges still owe steps on these servers, in the repository named [repo] when one is picked. Null while
 * a server's steps aren't known: none of them was read yet, or the last read failed (`owedCount` in
 * `SessionListView.swift`).
 */
fun owedCount(queues: List<ServerQueues>, repo: String?): Int? {
    if (queues.any { !it.owed.loaded || it.owed.problem != null }) return null
    return queues.sumOf { at -> at.records.count { repo == null || HerdPartition.repoName(it.repoPath) == repo } }
}
