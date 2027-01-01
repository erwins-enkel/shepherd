package run.shepherd.android.epics

import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.DrainRunSlots
import run.shepherd.android.api.models.DrainRunSummary
import run.shepherd.android.api.models.DrainSlotHolder
import run.shepherd.android.api.models.DrainStatus
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicMode
import run.shepherd.android.api.models.EpicRun
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.EpicSource
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.ShepherdJson

val calendar = EpicKey("/repos/calendar", 193)

fun child(
    number: Long,
    blockedBy: List<Long> = emptyList(),
    state: EpicChildState = EpicChildState.blocked,
    session: String? = null,
    title: String = "Child $number",
    order: Long = number,
) =
    EpicChild(
        number = number,
        title = title,
        url = "https://github.com/team/calendar/issues/$number",
        order = order,
        body = "Body $number",
        blockedBy = blockedBy,
        state = state,
        sessionId = session,
        prNumber = null,
        issueClosed = false,
        integrationMerged = false,
        claimed = false,
    )

fun epic(
    children: List<EpicChild>,
    key: EpicKey = EpicKey("/repos/media", 111),
    title: String = "Epic: Content-Plan-Kalender",
    status: EpicRunStatus = EpicRunStatus.running,
    mode: EpicMode = EpicMode.auto,
) =
    Epic(
        repoPath = key.repo,
        parentIssueNumber = key.parent,
        parentTitle = title,
        source = EpicSource.native,
        children = children,
        warnings = emptyList(),
        run = EpicRun(key.repo, key.parent, mode, status),
    )

/** #101 → #102, #103; #103 → #104–#106, #108–#110; #106 → #107 (`EpicFixtures.swift`). */
fun content111(
    states: Map<Long, EpicChildState> = emptyMap(),
    sessions: Map<Long, String> = emptyMap(),
): Epic {
    val edges = mapOf(102L to 101L, 103L to 101L, 107L to 106L) + listOf(104L, 105L, 106L, 108L, 109L, 110L).associateWith { 103L }
    return epic(
        (101L..110L).map {
            val state = states[it] ?: if (it == 101L) EpicChildState.running else EpicChildState.blocked
            child(it, listOfNotNull(edges[it]), state, sessions[it])
        }
    )
}

fun allMerged() = (101L..110L).associateWith { EpicChildState.merged }

/** A running, attended epic with one child of every kind (`IOSEpicControlTests.fixture`). */
fun epic193(status: EpicRunStatus = EpicRunStatus.running, mode: EpicMode = EpicMode.attended): Epic {
    val children =
        listOf(
            child(187, state = EpicChildState.merged),
            child(188, state = EpicChildState.ready),
            child(189, state = EpicChildState.running, session = "s-189"),
            child(190, listOf(189), EpicChildState.blocked),
            child(191, state = EpicChildState.inMinusReview, session = "s-191").copy(prNumber = 211),
            child(192, listOf(190), EpicChildState.blocked),
        )
    val epic = epic(children, calendar, "Epic: Calendar", status, mode)
    return epic.copy(run = epic.run.copy(agentProvider = AgentProvider.claude, model = "opus", effort = "high"))
}

val studio = SessionHost("studio-1234567890", "Studio", InstancePlatform.macos)

fun drain(
    reason: String? = null,
    detail: String? = null,
    parent: Long? = 193,
    leader: Long? = parent,
    repo: String = "/repos/calendar",
    paused: Boolean = reason != null,
): DrainStatus {
    fun holder(id: String, desig: String, host: SessionHost? = null) = DrainSlotHolder(id, desig, 189, parent, host)
    return DrainStatus(
        repoPath = repo,
        enabled = true,
        paused = paused,
        reason = reason,
        detail = detail,
        queued = 0,
        inFlight = 0,
        max = 1,
        epicParent = parent,
        runSummary =
            DrainRunSummary(
                leadingEpic = leader,
                windingDown = emptyList(),
                slots = DrainRunSlots(2, 3, listOf(holder("s-7", "TASK-07"), holder("s-9", "TASK-09", studio))),
                next = emptyList(),
                after = emptyList(),
                landingRepairs = listOf(holder("s-8", "TASK-08")),
            ),
    )
}

/** [landing] goes in as it is, with a comma at its end. */
fun completedJson(parent: Long = 193, landing: String = "", repo: String = "/repos/a") =
    """
    {"repoPath":${JsonPrimitive(repo)},"parentIssueNumber":$parent,"parentTitle":"Epic: Calendar","completedAt":1800000000000,
     $landing
     "children":[{"number":188,"title":"Views","url":"https://github.com/team/calendar/issues/188","prNumber":201,
       "prUrl":"https://github.com/team/calendar/pull/201","mergedAt":1799999000000,"integrated":true},
      {"number":189,"title":"#189","url":"https://github.com/team/calendar/issues/189","prNumber":null,"prUrl":null,
       "mergedAt":null,"integrated":false}],
     "landingPrNumber":210,"landingPrUrl":"https://github.com/team/calendar/pull/210","landingState":"open",
     "migrationPaths":[],"migrationsAckedAt":null,"landingRebasePauseReason":null,"landingConflictReworkCount":0,
     "integrationBranch":"epic/193-calendar"}
    """
        .trimIndent()

fun completed(parent: Long = 193, repo: String = "/repos/a"): CompletedEpic =
    ShepherdJson.decodeFromString<CompletedEpic>(completedJson(parent, repo = repo))
