package run.shepherd.android.herd

import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrReview
import run.shepherd.android.api.models.PrReviewBlock
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson

const val NOW = 1_800_000_000_000

/** A session that does nothing special; tests `copy` what they care about. */
fun session(id: String = "s1", status: SessionStatus = SessionStatus.idle, repo: String = "/repos/a"): Session =
    ShepherdJson.decodeFromString<Session>(sessionJson(id)).copy(status = status, repoPath = repo)

fun sessionJson(id: String, status: String = "idle", name: String = "session $id") =
    """
    {"id":"$id","desig":"TASK-$id","name":"$name","prompt":"do the thing",
     "repoPath":"/repos/a","baseBranch":"main","branch":null,"worktreePath":"/repos/a-$id",
     "isolated":true,"herdrSession":"h","herdrAgentId":"a","claudeSessionId":"c","model":null,
     "effort":null,"readyToMerge":false,"mergingSince":null,"autopilotEnabled":null,
     "autopilotPaused":false,"autopilotComplete":false,"planGateEnabled":null,"planPhase":null,
     "autoMergeEnabled":null,"auto":false,"issueNumber":null,"sandboxApplied":null,
     "status":"$status","lastState":"idle","createdAt":$NOW,"updatedAt":$NOW,"archivedAt":null,
     "archiveReason":null,"haltReason":null,"haltedAt":null,"manualSteps":[]}
    """
        .trimIndent()

fun git(state: PrState = PrState.`open`, checks: ChecksState = ChecksState.success) =
    GitState(state = state, checks = checks, deployConfigured = false)

val reviewBlock = PrReviewBlock("r1", PrReviewBlock.State.changes_requested)

fun review(state: PrReviewState) = PrReview(state, "r1", 0)

fun verdict(decision: ReviewDecision = ReviewDecision.changes_requested) =
    ReviewVerdict(
        sessionId = "s1",
        headSha = "x",
        decision = decision,
        summary = "review",
        body = "review",
        findings = listOf("fix it"),
        addressRound = 1,
        addressCap = 3,
        finalRoundPending = false,
        finalRoundTimeoutMs = 900_000,
        updatedAt = 0,
    )
