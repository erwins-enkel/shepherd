package run.shepherd.android.actions

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ClearMergedPreview
import run.shepherd.android.api.models.ClearMergedResult
import run.shepherd.android.api.models.ComposeLeftover
import run.shepherd.android.api.models.ComposeLeftovers
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrReviewTrigger
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.RelaunchResult
import run.shepherd.android.api.models.RenameResult
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionMoveRequest
import run.shepherd.android.api.models.SessionMoveResponse
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.SteerLogEntry
import run.shepherd.android.api.models.WorktreeStatus
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.MergeStep
import run.shepherd.android.server.ReviewerList
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

fun situation(
    session: Session = session(),
    git: GitState? = null,
    shown: SessionStatus = session.status,
    live: Boolean = true,
) = ActionSituation(session, git, shown, live, NOW)

/** An open pull request that GitHub would merge. */
fun openPr(number: Long = 42, head: String = "head") =
    git().copy(number = number, kind = ForgeKind.github, mergeStateStatus = MergeStateStatus.clean, headSha = head)

fun worktree(dirty: Boolean? = false, ahead: Long? = 0, head: String? = "head") =
    WorktreeStatus("main", "origin/main", false, "b", head, "m", "b", 0, ahead, null, ahead, emptyList(), dirty)

fun leftovers(vararg keys: String, unavailable: Boolean = false) =
    ComposeLeftovers(keys.map { ComposeLeftover(ComposeLeftover.Kind.process, it, null, it) }, unavailable)

/** A server that records what was written. While [hold] is set, no write gets an answer. */
class FakeActions : ActionServer {
    val calls = mutableListOf<String>()
    var hold: CompletableDeferred<Unit>? = null

    /** What every plain write answers. */
    var plain: Written<Unit> = Written.Done(Unit)
    var renamed: Written<RenameResult>? = null
    var steered: Written<Boolean> = Written.Done(true)
    var relaunched: Written<RelaunchResult> = Written.Done(RelaunchResult(session("s2"), archived = true))
    var replaced: Written<Session> = Written.Done(session())
    var moved: Written<SessionMoveResponse> = Written.Done(SessionMoveResponse(archived = true, session = session("moved")))
    var reviewed: Written<PrReviewTrigger> = Written.Done(PrReviewTrigger.started)
    var merged: Written<MergeStep> = Written.Done(MergeStep.Merged)
    var closed: Written<Unit> = Written.Done(Unit)

    /** What the other steps of a pull request answer. */
    var stepped: Written<Unit> = Written.Done(Unit)
    var archived: Written<Unit> = Written.Done(Unit)
    var cleared: Written<ClearMergedResult> = Written.Done(ClearMergedResult(emptyList(), 0))

    /** A null here fails the read. */
    var leftovers: ComposeLeftovers? = leftovers()
    var reviewers: ReviewerList? = null
    var worktree: WorktreeStatus? = worktree()
    var preview: ClearMergedPreview? = null
    var config: RepoConfig? = null
    var steerLog: List<SteerLogEntry>? = emptyList()
    var gitFails = false
    var git: GitState? = git(PrState.none)

    /** What [git] becomes once a pull request step was asked for. */
    var gitAfter: (() -> Unit)? = null
    var relaunch: RelaunchRequest? = null
    val replacements = mutableListOf<ComposeReplaceRequest>()
    val moves = mutableListOf<SessionMoveRequest>()
    val merges = mutableListOf<MergeConfirmation>()
    val choices = mutableListOf<Pair<MergeMethod?, Boolean>>()

    private suspend fun <T> write(call: String, result: () -> T): T {
        calls += call
        hold?.await()
        return result()
    }

    private fun <T> read(value: T?): T = value ?: throw ServerProblemException(ServerProblem.Unreachable)

    override suspend fun stop(id: String) = write("stop") { plain }

    override suspend fun resume(id: String) = write("resume") { plain }

    override suspend fun shelve(id: String, shelved: Boolean) = write("shelve $shelved") { plain }

    override suspend fun ready(id: String, ready: Boolean) = write("ready $ready") { plain }

    override suspend fun recap(id: String) = write("recap") { plain }

    override suspend fun rename(id: String, name: String) =
        write("rename $name") { renamed ?: Written.Done(RenameResult(session().copy(name = name), true)) }

    override suspend fun amend(id: String, text: String, steer: Boolean) = write("amend $steer $text") { steered }

    override suspend fun relaunch(id: String, changes: RelaunchRequest) =
        write("relaunch") { relaunched.also { relaunch = changes } }

    override suspend fun replace(id: String, choice: ComposeReplaceRequest) =
        write("replace") { replaced.also { replacements += choice } }

    override suspend fun move(id: String, choice: SessionMoveRequest) = write("move") { moved.also { moves += choice } }

    override suspend fun autopilot(id: String, on: Boolean) = write("autopilot $on") { plain }

    override suspend fun autoMerge(id: String, on: Boolean) = write("automerge $on") { plain }

    override suspend fun merge(id: String, confirmed: MergeConfirmation, method: MergeMethod?, deleteBranch: Boolean) =
        write("merge") {
            merges += confirmed
            choices += method to deleteBranch
            merged.also { gitAfter?.invoke() }
        }

    override suspend fun review(id: String) = write("review") { reviewed }

    override suspend fun sendComments(id: String, comments: List<String>) = write("send ${comments.joinToString(",")}") { plain }

    override suspend fun dismissComments(id: String, comments: List<String>) =
        write("dismiss ${comments.joinToString(",")}") { plain }

    override suspend fun signOff(id: String, head: String) = write("sign off $head") { plain }

    override suspend fun acknowledgeSteps(id: String) = write("acknowledge") { plain }

    override suspend fun restartCi(id: String, job: String) = write("restart $job") { plain }

    override suspend fun tickStep(id: String, step: String, done: Boolean) = write("tick $step $done") { plain }

    override suspend fun hideArtifacts(id: String) = write("hide") { plain }

    override suspend fun openPr(id: String) = write("open") { stepped.also { gitAfter?.invoke() } }

    override suspend fun setDraft(id: String, draft: Boolean) = write("draft $draft") { stepped.also { gitAfter?.invoke() } }

    override suspend fun reviewers(id: String) = read(reviewers)

    override suspend fun requestReview(id: String, number: Long, reviewer: String) =
        write("request $number $reviewer") { stepped.also { gitAfter?.invoke() } }

    override suspend fun close(id: String) = write("close") { closed.also { gitAfter?.invoke() } }

    override suspend fun archive(id: String, reap: List<String>?) =
        write("archive" + reap?.joinToString(",", " ").orEmpty()) { archived }

    override suspend fun clearMerged(ids: List<String>) = write("clear ${ids.joinToString(",")}") { cleared }

    override suspend fun mergedPreview() = read(preview)

    override suspend fun leftovers(id: String) = read(leftovers)

    override suspend fun git(id: String) = if (gitFails) read(null) else git

    override suspend fun worktree(id: String) = read(worktree)

    override suspend fun steerLog(id: String) = read(steerLog)

    override suspend fun repoConfig(repo: String) = read(config)

    override suspend fun repos(): List<Repo> = read(null)

    override suspend fun mythosAvailable() = false
}

/** A server that says where a session can go on. A null [answer] is one that doesn't know the choice. */
class FakeMachines : MachineServer {
    var answer: () -> PlacementPreview? = { null }
    val asked = mutableListOf<PlacementRequest>()

    override suspend fun preview(request: PlacementRequest) = answer().also { asked += request }

    override suspend fun derive(request: RequirementsDeriveRequest) = error("not asked here")
}

/** One session's actions against [server], with a situation the test changes. */
class Bench(scope: CoroutineScope, var now: ActionSituation? = situation(), val server: FakeActions = FakeActions()) {
    var refreshes = 0
    var ids = 0

    /** How often the pull request tab read the state. */
    var reads = 0

    /** What the list says about the pull request. */
    var pr: PrSituation? = null
    var clock = NOW
    val steers = mutableListOf<String>()
    var steered: SendProblem? = null
    val machines = FakeMachines()
    val listed = mutableListOf<Pair<String, Feedback?>>()
    val held = mutableListOf<Feedback>()
    val actions =
        SessionActions(
            "s1",
            server,
            machines,
            { now },
            { refreshes++ },
            { session, done -> listed += session.id to done },
            { held += it },
            scope,
            { "request ${++ids}" },
            { pr },
            { text -> steered.also { steers += text } },
            {
                reads++
                server.git("s1")
            },
            { clock },
        )

    init {
        actions.enter()
    }
}

val codex = AgentProvider.codex
