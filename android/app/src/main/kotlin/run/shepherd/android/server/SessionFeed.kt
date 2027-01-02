package run.shepherd.android.server

import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.encodeToJsonElement
import retrofit2.Response
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.RemoteSessionsEvent
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SpawnProgressEvent
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.HerdData
import run.shepherd.android.machines.MachineWords

internal typealias Install = (Known) -> Known

private typealias Part = FeedPart

/** One of the reads that together make up the list. */
enum class FeedPart(
    internal val read: suspend (DefaultApi) -> Install,
    /** The list needs it, not only the session's own screen. */
    internal val listed: Boolean = true,
) {
    Sessions({ api -> read { api.listSessions() }.let { all -> { known -> known.withSessions(all) } } }),
    Git(part({ gitStates() }) { copy(git = it) }),
    Activity(part({ activityStates() }) { copy(activity = it) }),
    Verdicts(part({ listReviews() }) { copy(verdicts = it) }),
    CriticRunning(part({ listReviewsInflight() }) { all -> copy(criticRunning = all.mapTo(mutableSetOf()) { it.id }) }),
    WorkingBlocked(part({ getWorkingBlocked() }) { copy(workingBlocked = it) }),
    Blocks(part({ getBlocks() }) { copy(blocks = it) }),
    Holds(part({ getHolds() }) { copy(holds = it) }, listed = false),
    PlanGates(part({ listPlanGates() }) { copy(planGates = it) }),
    PlanReviewRunning(part({ listPlanGatesInflight() }) { copy(planReviewRunning = reviewers(it)) }),
    Recaps(part({ listRecaps() }) { copy(recaps = it) }),
    Queues(part({ listBuildQueues() }) { withQueues(it) }),
    ReviewComments(part({ listPendingReviewFeedback() }) { copy(reviewComments = it) }, listed = false),
    AutoMerge(part({ listAutomerge() }) { all -> copy(autoMerge = all.associateBy { it.repoPath }) }, listed = false),
    AgentAlive(part({ claudeAliveStates() }) { copy(agentAlive = it) }, listed = false),
    GhRequests(part({ listGhPermissionRequests() }) { copy(ghRequests = it) }, listed = false),
    RepoRequests(part({ listSharedRepoRequests() }) { copy(repoRequests = it) }, listed = false),
    Subagents(part({ subagentsSnapshot() }) { copy(subagents = it) }, listed = false),
    BackgroundBusy(part({ getBackgroundBusy() }) { copy(backgroundBusy = it) }, listed = false),
    OwedSteps(
        part({ listOutstandingManualSteps() }) { all -> copy(owedSteps = all.associateBy { it.sessionId }) },
        listed = false,
    ),
    Drain(part({ listDrain() }) { all -> copy(drain = all.associateBy { it.repoPath }) }),
    CompletedEpics(part({ listCompletedEpics() }) { copy(completedEpics = it) }),
    Dispatches({ api ->
        val waiting = ofMachines { api.listRemoteDispatches() }?.dispatches.orEmpty()
        val installed: Install = { it.copy(herd = it.herd.copy(dispatches = waiting.filter(MachineWords::shown))) }
        installed
    }),
    Settings(part({ getSettings() }) { copy(setupPending = it.firstRunPending) }),
    RemoteEpics({ api ->
        val epics = ofMachines { api.listRemoteEpics() }?.epics.orEmpty()
        val installed: Install = { it.withEpics(epics) }
        installed
    }),
}

/**
 * Null from a server that has no such thing, and for a token that may not see it.
 *
 * @throws ServerProblemException or [SignInExpiredException]
 */
private suspend fun <T> ofMachines(request: suspend () -> Response<T>): T? {
    val response = answer(request)
    return if (response.code() == 404 || response.code() == 403) null else read { response }
}

/** @throws ServerProblemException or [SignInExpiredException] from the read it returns */
private fun <T> part(
    request: suspend DefaultApi.() -> Response<T>,
    install: HerdData.(T) -> HerdData,
): suspend (DefaultApi) -> Install = { api ->
    val value = read { api.request() }
    val installed: Install = { it.copy(herd = it.herd.install(value)) }
    installed
}

/**
 * Keeps one server's session list current while the app is visible.
 *
 * One coroutine works through frames, finished reads and connection changes in the order they
 * arrive. The socket opens before anything is read, and frames that come in during a read are
 * applied again on top of its answer, so no change falls in between.
 */
class SessionFeed
internal constructor(
    private val api: DefaultApi,
    /** For what goes through to a connected machine. Its requests don't hold up those of [api]. */
    private val machineApi: DefaultApi,
    private val stream: EventStream,
    private val scope: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis,
    private val onSignInExpired: () -> Unit,
) {
    private sealed interface Input {
        data class Stream(val event: StreamEvent) : Input

        data class Read(val part: Part, val job: Job, val outcome: Result<Install>) : Input

        data class MachineRead(
            val machine: String,
            val reading: MachineReading,
            val part: MachinePart,
            val outcome: Result<(HerdData) -> HerdData>,
        ) : Input

        data class Created(val session: Session) : Input

        data object Refresh : Input

        data object Epics : Input

        data object Dispatches : Input

        data object Hidden : Input
    }

    private class Reading(val job: Job, /** Frames up to here are in the answer. */ val since: Long)

    /** The details of one machine being read. [frames] about it that came in meanwhile are newer than the answers. */
    private class MachineReading(val job: Job, var open: Int = MachinePart.entries.size) {
        val frames = mutableListOf<StreamEvent.Frame>()
        var again = false
    }

    private val inputs = Channel<Input>(Channel.UNLIMITED)
    private val mutableState = MutableStateFlow(FeedState())
    val state: StateFlow<FeedState> = mutableState.asStateFlow()
    private val mutableSpawns = MutableSharedFlow<SpawnProgressEvent>(extraBufferCapacity = 16)

    /** How far the sessions that are being started have come. */
    val spawns: SharedFlow<SpawnProgressEvent> = mutableSpawns.asSharedFlow()

    private val mutableServerFrames = MutableSharedFlow<StreamEvent.Frame>(extraBufferCapacity = Int.MAX_VALUE)

    /** The frames about the server itself ([OF_SERVER]), in their order. None is dropped: some say only once that something ended. */
    val serverFrames: SharedFlow<StreamEvent.Frame> = mutableServerFrames.asSharedFlow()

    private val mutableNews = MutableStateFlow(emptyMap<String, Long>())

    /** How often each of the [ANNOUNCED] frames came. They only say that something outside this list changed. */
    val news: StateFlow<Map<String, Long>> = mutableNews.asStateFlow()

    // Everything below belongs to the one coroutine that runs [work].
    private var known = Known()
    private var connected = false
    private val everRead = mutableSetOf<Part>()

    /** Those whose last read failed. */
    private val failed = mutableSetOf<Part>()
    private val reading = mutableMapOf<Part, Reading>()
    /** Asked for again while already being read. */
    private val again = mutableSetOf<Part>()
    /** Kept only while something is being read. */
    private val frames = ArrayDeque<Pair<Long, StreamEvent.Frame>>()
    private var frameCount = 0L
    private val machineReading = mutableMapOf<String, MachineReading>()

    /** Follows [phase] until the scope ends. */
    internal fun follow(phase: StateFlow<AppPhase>) {
        scope.launch { for (input in inputs) work(input) }
        scope.launch { phase.collect { stream.setActive(it == AppPhase.Active) } }
        scope.launch {
            phase
                .map { it != AppPhase.Background }
                .distinctUntilChanged()
                .collectLatest { visible ->
                    if (!visible) return@collectLatest
                    try {
                        stream.run { inputs.send(Input.Stream(it)) }
                    } finally {
                        inputs.trySend(Input.Hidden)
                    }
                }
        }
    }

    /** Reads everything again; without a connection it tries to get one first, without waiting. */
    fun refresh() {
        inputs.trySend(Input.Refresh)
    }

    /** Reads again what holds epics up and which are finished. */
    fun rereadEpics() {
        inputs.trySend(Input.Epics)
    }

    /** Reads again which tasks wait for a machine. */
    fun rereadDispatches() {
        inputs.trySend(Input.Dispatches)
    }

    /** Lists a session this phone just created, without waiting for the server to announce it. */
    suspend fun add(session: Session) {
        inputs.send(Input.Created(session))
        // Before the first read there is no list it could be missing from.
        withTimeoutOrNull(2.seconds) { state.first { !it.loaded || it.session(session.id) != null } }
    }

    private suspend fun work(input: Input) {
        when (input) {
            is Input.Stream ->
                when (val event = input.event) {
                    StreamEvent.Connected -> {
                        connected = true
                        known = known.unseen()
                        Part.entries.forEach(::read)
                    }
                    is StreamEvent.Frame -> frame(event)
                    is StreamEvent.Lost -> disconnected(event.problem)
                    StreamEvent.Refused -> onSignInExpired()
                }
            is Input.Read -> if (reading[input.part]?.job == input.job) finished(input)
            is Input.MachineRead -> if (machineReading[input.machine] === input.reading) finished(input)
            is Input.Created -> apply(StreamEvent.Frame("session:new", ShepherdJson.encodeToJsonElement(input.session)))
            Input.Refresh -> {
                mutableState.value = mutableState.value.copy(refreshing = true)
                if (connected) Part.entries.forEach(::read) else stream.reconnectNow()
            }
            Input.Epics -> if (connected) listOf(Part.Drain, Part.CompletedEpics).forEach(::read)
            Input.Dispatches -> if (connected) read(Part.Dispatches)
            Input.Hidden -> {
                disconnected(null)
                mutableState.value = mutableState.value.copy(problem = null, refreshing = false)
            }
        }
    }

    private fun read(part: Part) {
        if (part in reading) {
            again += part
            return
        }
        val since = frameCount
        // Lazy, so the answer can't arrive before the read is on record.
        lateinit var job: Job
        job =
            scope.launch(start = CoroutineStart.LAZY) {
                val outcome =
                    try {
                        Result.success(part.read(api))
                    } catch (e: ServerProblemException) {
                        Result.failure(e)
                    } catch (e: SignInExpiredException) {
                        Result.failure(e)
                    }
                inputs.send(Input.Read(part, job, outcome))
            }
        reading[part] = Reading(job, since)
        job.start()
    }

    private fun frame(frame: StreamEvent.Frame) {
        // Left over from a connection that was given up; the next one reads everything again.
        if (!connected) return
        if (frame.name in ANNOUNCED && !isRemote(frame)) mutableNews.update { it + (frame.name to (it[frame.name] ?: 0) + 1) }
        when {
            isRemote(frame) -> remote(frame)
            // It carries the hold, but not what the session asks.
            frame.name == SESSION_HOLD -> {
                apply(frame)
                BLOCKED.forEach(::read)
            }
            frame.name in REREAD -> REREAD.getValue(frame.name).forEach(::read)
            // It doesn't say whether the epic can be landed.
            frame.name == EPIC_COMPLETED -> {
                apply(frame)
                read(Part.CompletedEpics)
            }
            OF_SERVER.any(frame.name::startsWith) -> mutableServerFrames.tryEmit(frame)
            frame.name == "spawn:progress" -> progress(frame)?.let(mutableSpawns::tryEmit)
            else -> apply(frame)
        }
    }

    private fun isRemote(frame: StreamEvent.Frame): Boolean =
        // A waiting task names the machine it waits for, but it is this server's.
        frame.name == Known.REMOTE_SESSIONS ||
            (frame.name != Known.REMOTE_DISPATCH && (frame.data as? JsonObject)?.get("host") is JsonObject)

    /** About a session of a connected machine. */
    private fun remote(frame: StreamEvent.Frame) {
        val machine =
            try {
                if (frame.name == Known.REMOTE_SESSIONS) decode<RemoteSessionsEvent>(frame.data).instanceId
                else frame.host?.instanceId
            } catch (_: IllegalArgumentException) {
                // Not what its name says.
                null
            } ?: return
        machineReading[machine]?.frames?.add(frame)
        apply(frame)
        // The whole list comes when the machine is back, and then its details may all have changed.
        if (frame.name == Known.REMOTE_SESSIONS || frame.name == SESSION_HOLD || frame.name in REREAD) readMachine(machine)
    }

    /** Reads what [id] says about its sessions. Each answer counts by itself, and none holds up the list. */
    private fun readMachine(id: String) {
        val machine = known.machines[id]
        if (machine == null || machine.disconnected) {
            machineReading.remove(id)?.job?.cancel()
            return
        }
        machineReading[id]?.let {
            it.again = true
            return
        }
        val reading = MachineReading(Job(scope.coroutineContext.job))
        machineReading[id] = reading
        for (part in MachinePart.entries)
            scope.launch(reading.job) {
                val outcome =
                    try {
                        Result.success(part.read(machineApi, id))
                    } catch (e: ServerProblemException) {
                        Result.failure(e)
                    } catch (e: SignInExpiredException) {
                        Result.failure(e)
                    }
                inputs.send(Input.MachineRead(id, reading, part, outcome))
            }
    }

    private fun finished(read: Input.MachineRead) {
        if (read.outcome.exceptionOrNull() is SignInExpiredException) return onSignInExpired()
        val install = read.outcome.getOrNull()
        known.machines[read.machine]?.let { before ->
            val unread = if (install == null) before.unread + read.part else before.unread - read.part
            val seen = if (install == null || before.disconnected) before.seen else before.seen + read.part
            val herd = install?.let { it(before.herd) } ?: before.herd
            known = known.copy(machines = known.machines + (read.machine to before.copy(herd = herd, unread = unread, seen = seen)))
            if (install != null) for (frame in read.reading.frames) known = known.afterOrSame(frame)
        }
        if (--read.reading.open == 0) {
            machineReading -= read.machine
            read.reading.job.cancel()
            known.machines[read.machine]?.let { known = known.copy(machines = known.machines + (read.machine to it.copy(herd = it.herd.pruned()))) }
            if (read.reading.again) readMachine(read.machine)
        }
        publish()
    }

    private fun progress(frame: StreamEvent.Frame): SpawnProgressEvent? =
        try {
            decode<SpawnProgressEvent>(frame.data)
        } catch (_: IllegalArgumentException) {
            // Not what its name says.
            null
        }

    private fun apply(frame: StreamEvent.Frame) {
        frameCount++
        if (reading.isNotEmpty()) frames += frameCount to frame
        val after = known.afterOrSame(frame)
        if (after === known) return
        known = after
        publish()
    }

    private suspend fun finished(read: Input.Read) {
        val since = reading.remove(read.part)!!.since
        val install = read.outcome.getOrElse { failure ->
            when {
                failure is SignInExpiredException -> return onSignInExpired()
                read.part == Part.Sessions && failure is ServerProblemException -> {
                    // Without the sessions the connection is of no use.
                    stream.fail()
                    return disconnected(failure.problem)
                }
                else -> null
            }
        }
        if (install != null) {
            everRead += read.part
            failed -= read.part
            known = install(known)
            for ((number, frame) in frames) if (number > since) known = known.afterOrSame(frame)
            if (read.part == Part.Sessions) known.machines.keys.forEach(::readMachine)
        }
        else failed += read.part
        if (again.remove(read.part)) read(read.part)
        if (reading.isEmpty()) {
            frames.clear()
            known = known.copy(herd = known.herd.pruned())
        }
        publish()
    }

    private fun Known.afterOrSame(frame: StreamEvent.Frame): Known =
        try {
            after(frame)
        } catch (_: IllegalArgumentException) {
            // Not what its name says, a JSON error included. One such frame must not end the list.
            this
        }

    private fun publish() {
        val before = mutableState.value
        val settled = reading.isEmpty()
        // Sessions that were never read are not an empty list.
        if (Part.Sessions !in everRead) return
        // Without the pull requests every session would first turn up in the wrong group.
        if (!before.loaded && !settled) return
        val live = connected && (before.live || settled)
        mutableState.value =
            before.copy(
                herd = known.herd,
                machines = known.machines,
                remoteEpics = known.epics,
                loaded = true,
                live = live,
                problem = if (live) null else before.problem,
                unread = Part.entries.filterTo(mutableSetOf()) { it !in everRead || it in failed },
                incomplete = Part.entries.any { it.listed && it !in everRead },
                refreshing = before.refreshing && !settled,
            )
    }

    /** [problem] is null when the socket had been open. */
    private fun disconnected(problem: ServerProblem?) {
        connected = false
        reading.values.forEach { it.job.cancel() }
        reading.clear()
        machineReading.values.forEach { it.job.cancel() }
        machineReading.clear()
        again.clear()
        frames.clear()
        val before = mutableState.value
        mutableState.value =
            before.copy(
                live = false,
                // A connection that ended before it delivered anything is a failure too.
                problem = problem ?: before.problem ?: ServerProblem.Unreachable.takeIf { !before.live },
                lastContact = if (before.live) now() else before.lastContact,
                refreshing = before.refreshing && problem == null,
            )
    }

    internal companion object {
        const val UP_NEXT_CHANGED = "upnext:changed"
        const val SESSION_HOLD = "session:hold"
        const val HELD_CHANGED = "held:changed"
        const val FILTER_CHANGED = "settings:issue-filter"
        const val DIAGNOSTICS_CHANGED = "diagnostics:status"
        const val STEPS_CHANGED = "post-merge-steps:changed"
        const val SESSION_NEW = "session:new"
        const val SESSION_ARCHIVED = "session:archived"
        const val SESSION_RECAP = "session:recap"
        const val EPIC_COMPLETED = "epic:completed"
        const val EPIC_CLEARED = "epic:completed-cleared"

        private val OF_SERVER = listOf("usage:limits", "herdr-update:", "codex-update:")

        private val ANNOUNCED =
            setOf(
                UP_NEXT_CHANGED,
                HELD_CHANGED,
                FILTER_CHANGED,
                DIAGNOSTICS_CHANGED,
                STEPS_CHANGED,
                SESSION_NEW,
                SESSION_ARCHIVED,
                SESSION_RECAP,
                EPIC_COMPLETED,
                EPIC_CLEARED,
            )

        private val BLOCKED = setOf(Part.WorkingBlocked, Part.Blocks)

        /** They only say that something changed. */
        private val REREAD =
            mapOf(
                HELD_CHANGED to BLOCKED,
                STEPS_CHANGED to setOf(Part.OwedSteps),
            )
    }
}
