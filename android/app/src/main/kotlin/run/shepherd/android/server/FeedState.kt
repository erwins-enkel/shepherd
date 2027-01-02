package run.shepherd.android.server

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import run.shepherd.android.actions.CiRestartFailure
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.CompletedEpicClearedEvent
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.api.models.ReviewFeedbackPending
import run.shepherd.android.api.models.Session
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.key
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.machines.MachineWords

/** The session list of one server and how far it can be trusted. */
data class FeedState(
    val herd: HerdData = HerdData(),
    /** The sessions of connected machines, by instance id. Nothing that decides about [herd] looks at them. */
    val machines: Map<String, MachineHerd> = emptyMap(),
    /** The epics connected machines lead, by instance id. They run there: this server only passes them on. */
    val remoteEpics: Map<String, List<RemoteEpic>> = emptyMap(),
    /** False until the sessions were read once: [herd] says nothing yet. */
    val loaded: Boolean = false,
    /** The socket is open and everything was read since it opened. */
    val live: Boolean = false,
    /** Why the last attempt failed; null while the first one is still running. */
    val problem: ServerProblem? = null,
    /** Something that decides about the list was never read, so groups and badges may be wrong. */
    val incomplete: Boolean = false,
    /** What was never read, or not the last time it was asked for: [herd] may be missing or out of date there. */
    val unread: Set<FeedPart> = emptySet(),
    /** Until when [herd] was current, once it no longer is. */
    val lastContact: Long? = null,
    /** The operator asked for fresh data and it isn't there yet. */
    val refreshing: Boolean = false,
) {
    /** The machine session [id] is mirrored from. A session of the server itself wins over one with the same id. */
    fun machineOf(id: String): MachineHerd? =
        if (herd.sessions.any { it.id == id }) null else machines.values.firstOrNull { m -> m.herd.sessions.any { it.id == id } }

    /** What is known about session [id] and those beside it, wherever it runs. */
    fun herdOf(id: String): HerdData = machineOf(id)?.herd ?: herd

    /** What is shown about session [id] is current, and the session can be reached. */
    fun reaches(id: String): Boolean = live && machineOf(id)?.disconnected != true

    fun session(id: String): Session? = herdOf(id).sessions.firstOrNull { it.id == id }
}

/**
 * This list after one frame of `/events`. A field the frame leaves out keeps its value. Frames about
 * something else change nothing. What a frame says about a session that isn't listed is kept, since the
 * session may follow; [pruned] drops it if not.
 *
 * @throws IllegalArgumentException for a frame that isn't what its name says
 */
internal fun HerdData.after(frame: StreamEvent.Frame): HerdData {
    val change = changes[frame.name] ?: return this
    val data = frame.data as? JsonObject ?: throw IllegalArgumentException("${frame.name} is not an object")
    return change(data.read(keys[frame.name] ?: "id"), data)
}

/** What the frames that don't say `id` call it. */
private val keys = mapOf("queue:update" to "sessionId", "automerge:status" to "repoPath", "drain:status" to "repoPath") +
    listOf("update", "completed", "landing-gate", "completed-cleared").associate { "epic:$it" to "repoPath" }

private typealias Change = HerdData.(id: String, data: JsonObject) -> HerdData

internal inline fun <reified T> decode(element: JsonElement): T =
    try {
        ShepherdJson.decodeFromJsonElement(element)
    } catch (_: IndexOutOfBoundsException) {
        // What kotlinx.serialization throws for an object where the model has an enum.
        throw IllegalArgumentException("not a ${T::class.simpleName}")
    }

private inline fun <reified T> JsonObject.read(name: String): T =
    decode(get(name) ?: throw IllegalArgumentException("$name is missing"))

/** [otherwise] when the frame leaves [name] out; an explicit null is a value. */
private inline fun <reified T> JsonObject.read(name: String, otherwise: T): T = if (name in this) read(name) else otherwise

private fun <T> Map<String, T>.with(id: String, value: T?): Map<String, T> =
    if (value == null) this - id else this + (id to value)

private fun Set<String>.with(id: String, present: Boolean): Set<String> = if (present) this + id else this - id

private fun patch(change: Session.(JsonObject) -> Session): Change = { id, data ->
    if (sessions.none { it.id == id }) this
    else copy(sessions = sessions.map { if (it.id == id) it.change(data) else it })
}

private fun HerdData.keep(id: (String) -> Boolean): HerdData =
    copy(
        sessions = sessions.filter { id(it.id) },
        git = git.filterKeys(id),
        activity = activity.filterKeys(id),
        verdicts = verdicts.filterKeys(id),
        criticRunning = criticRunning.filterTo(mutableSetOf(), id),
        workingBlocked = workingBlocked.filterKeys(id),
        blocks = blocks.filterKeys(id),
        holds = holds?.filterKeys(id),
        planGates = planGates.filterKeys(id),
        planReviewRunning = planReviewRunning.filterKeys(id),
        recaps = recaps.filterKeys(id),
        queues = queues?.filterKeys(id),
        queueNews = queueNews.filterKeys(id),
        reviewComments = reviewComments?.filterKeys(id),
        agentAlive = agentAlive?.filterKeys(id),
        owedSteps = owedSteps?.filterKeys(id),
        ghRequests = ghRequests?.filterKeys(id),
        repoRequests = repoRequests?.filterKeys(id),
        subagents = subagents?.filterKeys(id),
        backgroundBusy = backgroundBusy?.filterKeys(id),
        restartFailures = restartFailures.filterKeys(id),
    )

private fun HerdData.withCompleted(epic: CompletedEpic): HerdData =
    copy(completedEpics = completedEpics?.map { if (it.key == epic.key) epic else it })

/** Without what is known about sessions that aren't listed. */
internal fun HerdData.pruned(): HerdData {
    val listed = sessions.mapTo(mutableSetOf()) { it.id }
    return keep { it in listed }
}

private val changes: Map<String, Change> =
    mapOf(
        "session:new" to
            { id, data ->
                val session = decode<Session>(data)
                if (sessions.any { it.id == id }) this
                else copy(sessions = sessions + session)
            },
        "session:archived" to { id, _ -> keep { it != id } },
        "session:status" to patch { copy(status = it.read("status")) },
        "session:renamed" to patch { copy(name = it.read("name"), branch = it.read("branch", branch)) },
        "session:ready" to patch { copy(readyToMerge = it.read("ready")) },
        "session:shelved" to patch { copy(shelved = it.read("shelved")) },
        "session:merging" to
            patch { copy(mergingSince = it.read("since", mergingSince), mergingTrainId = it.read("trainId", mergingTrainId)) },
        "session:autopilot" to
            patch {
                copy(
                    autopilotPaused = it.read("paused", autopilotPaused),
                    autopilotComplete = it.read("complete", autopilotComplete),
                    autopilotQuestion = it.read("question", autopilotQuestion),
                    autopilotEnabled = it.read("enabled", autopilotEnabled),
                )
            },
        "session:automerge" to patch { copy(autoMergeEnabled = it.read("enabled", autoMergeEnabled)) },
        "session:manual-steps" to
            patch {
                copy(
                    manualSteps = it.read("manualSteps", manualSteps),
                    manualStepsAckedAt = it.read("manualStepsAckedAt", manualStepsAckedAt),
                )
            },
        "session:artifacts" to patch { copy(artifacts = it.read("artifacts")) },
        "session:goal" to
            patch { copy(goalCondition = it.read("goalCondition", goalCondition), goalState = it.read("goalState", goalState)) },
        "session:halt" to
            patch { copy(haltReason = it.read("haltReason", haltReason), haltedAt = it.read("haltedAt", haltedAt)) },
        "session:gh-grants" to patch { copy(ghGrants = it.read("ghGrants")) },
        "session:shared-repo-grants" to patch { copy(sharedRepoGrants = it.read("sharedRepoGrants")) },
        "session:usage-pause" to patch { copy(usagePause = it.read("usagePause")) },
        "session:codex-speed" to
            patch {
                copy(
                    codexSpeed = it.read("codexSpeed", codexSpeed),
                    codexSpeedLaunch = it.read("codexSpeedLaunch", codexSpeedLaunch),
                    codexSpeedObserved = it.read("codexSpeedObserved", codexSpeedObserved),
                    codexStandardBlocked = it.read("codexStandardBlocked", codexStandardBlocked),
                )
            },
        "session:gh-permission-request" to
            { id, data -> copy(ghRequests = ghRequests?.with(id, data.read("request"))) },
        "session:shared-repo-request" to
            { id, data -> copy(repoRequests = repoRequests?.with(id, data.read("request"))) },
        "session:subagents" to { id, data -> copy(subagents = subagents?.with(id, data.read("subagents"))) },
        "session:background-busy" to
            { id, data -> copy(backgroundBusy = backgroundBusy?.with(id, data.read<Boolean>("busy"))) },
        "session:ci-restart-failed" to
            { id, data ->
                val failure = CiRestartFailure(data.read("reason"), (restartFailures[id]?.count ?: 0) + 1)
                copy(restartFailures = restartFailures + (id to failure))
            },
        "session:plangate" to
            { id, data ->
                val phased =
                    if (data["planPhase"].let { it == null || it is JsonNull }) this
                    else patch { copy(planPhase = it.read("planPhase")) }(id, data)
                val gate = data.read("gate", planGates[id])
                // A verdict ends the review that reached it.
                val landed = gate != null && "gate" in data
                phased.copy(
                    planGates = planGates.with(id, gate),
                    planReviewRunning = if (landed) planReviewRunning - id else planReviewRunning,
                )
            },
        "session:plangate-reviewing" to
            { id, data ->
                // Who reviews comes with the start, and again when it changes.
                val known = planReviewRunning[id] ?: Reviewer()
                val reviewer = data.read<Reviewer?>("env", null) ?: known
                copy(planReviewRunning = planReviewRunning.with(id, reviewer.takeIf { data.read("reviewing") }))
            },
        "session:block" to { id, data -> copy(blocks = blocks.with(id, data.read("block"))) },
        "session:hold" to { id, data -> copy(holds = holds?.with(id, data.read("hold"))) },
        "session:git" to { id, data -> copy(git = git.with(id, data.read("git"))) },
        "session:activity" to { id, data -> copy(activity = activity.with(id, data.read("activity"))) },
        // A verdict ends the review that reached it.
        "session:review" to
            { id, data -> copy(verdicts = verdicts.with(id, data.read("review")), criticRunning = criticRunning - id) },
        "session:reviewing" to
            { id, data -> copy(criticRunning = criticRunning.with(id, data.read("reviewing"))) },
        // Before the queues were read there is nothing to change; the read has it.
        "queue:update" to { id, data -> if (queues == null) this else withQueue(id, decode(data)) },
        // The same goes for these. Each one carries everything there is to say about its key.
        "session:review-feedback" to
            { id, data ->
                val pending = ReviewFeedbackPending(data.read("pending"), data.read("autoPaused"))
                // A pause is worth showing without a comment.
                val kept = pending.takeIf { it.items.isNotEmpty() || it.autoPaused }
                copy(reviewComments = reviewComments?.with(id, kept))
            },
        "automerge:status" to { repo, data -> copy(autoMerge = autoMerge?.with(repo, decode<AutoMergeStatus>(data))) },
        "session:claude-alive" to { id, data -> copy(agentAlive = agentAlive?.with(id, data.read<Boolean>("claudeAlive"))) },
        "session:recap" to { id, data -> copy(recaps = recaps.with(id, data.read("recap"))) },
        "drain:status" to { repo, data -> copy(drain = drain?.with(repo, decode<DrainStatus>(data))) },
        "epic:update" to
            { _, data ->
                val epic = decode<Epic>(data)
                copy(announcedEpics = announcedEpics + (epic.key to epic))
            },
        "epic:completed" to
            { _, data ->
                val epic = decode<CompletedEpic>(data)
                if (completedEpics.orEmpty().any { it.key == epic.key }) withCompleted(epic)
                else copy(completedEpics = completedEpics?.let { listOf(epic) + it })
            },
        // Only about one that is listed.
        "epic:landing-gate" to { _, data -> withCompleted(decode(data)) },
        "epic:completed-cleared" to
            { _, data ->
                val cleared = decode<CompletedEpicClearedEvent>(data)
                val key = EpicKey(cleared.repoPath, cleared.parentIssueNumber)
                copy(completedEpics = completedEpics?.filter { it.key != key })
            },
        Known.REMOTE_DISPATCH to
            { id, data ->
                val task = decode<RemoteDispatch>(data)
                val listed = dispatches.any { it.id == id }
                when {
                    MachineWords.shown(task) ->
                        copy(dispatches = if (listed) dispatches.map { if (it.id == id) task else it } else dispatches + task)
                    listed -> copy(dispatches = dispatches.filter { it.id != id }, settledDispatch = task)
                    else -> this
                }
            },
        "session:working-blocked" to
            { id, data -> copy(workingBlocked = workingBlocked.with(id, data.read("working"))) },
    )
