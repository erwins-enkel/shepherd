package run.shepherd.android.queues

import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DependabotCommandBody
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettingsPatch
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.herd.session
import run.shepherd.android.server.PrMergeAnswer
import run.shepherd.android.server.QueueServer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written

/** Answers what the test sets and notes what was asked, reads and writes apart. */
class FakeQueues : QueueServer {
    val reads = mutableListOf<String>()
    val writes = mutableListOf<String>()

    var upNext: suspend () -> Versioned<UpNextCachedSnapshot?> = { Versioned.New(snapshot(), null) }
    var recompute: suspend () -> Unit = {}
    var held = listOf<HeldQueueEntry>()
    var filter: IssueFilterSettings? = null
    var finished: suspend () -> Versioned<List<Session>> = { Versioned.New(emptyList(), null) }
    var recaps = mapOf<String, Recap>()
    var owed: suspend () -> List<PostMergeSteps> = { emptyList() }
    var body: suspend () -> String = { "body" }
    var sync: suspend () -> UpNextPr? = { null }
    var facts: suspend () -> LaunchFacts = { offline() }

    /** Starts what it is asked for. */
    var start: suspend (List<UpNextItem>) -> Written<UpNextStartResult> = { items ->
        Written.Done(UpNextStartResult(items.map { session(if (items.size == 1) "new" else "new ${it.number}").copy(issueNumber = it.number) }, emptyList(), emptyList()))
    }
    var merge: suspend (MergeConfirmation) -> Written<PrMergeAnswer> = { Written.Done(PrMergeAnswer.Merged) }
    var begin: suspend () -> Written<Session> = { Written.Done(session("new")) }
    var branch: suspend () -> String = { "trunk" }
    var create: suspend () -> Written<CreateSessionResult> = { Written.Done(CreateSessionResult.Created(session("new"))) }
    val created = mutableListOf<CreateSessionRequest>()
    var done: suspend () -> Written<Unit> = { Written.Done(Unit) }
    var save: suspend (IssueFilterSettingsPatch) -> Written<IssueFilterSettings?> = { Written.Done(null) }

    override suspend fun upNext(compute: Boolean, etag: String?): Versioned<UpNextCachedSnapshot?> {
        reads += "upNext${if (compute) " compute" else ""}${etag?.let { " $it" }.orEmpty()}"
        return upNext()
    }

    override suspend fun recompute() {
        reads += "recompute"
        recompute.invoke()
    }

    override suspend fun held(): List<HeldQueueEntry> = held.also { reads += "held" }

    override suspend fun filter(): IssueFilterSettings? = filter.also { reads += "filter" }

    override suspend fun finished(etag: String?): Versioned<List<Session>> {
        reads += "finished${etag?.let { " $it" }.orEmpty()}"
        return finished()
    }

    override suspend fun recaps(): Map<String, Recap> = recaps.also { reads += "recaps" }

    override suspend fun recap(id: String): Recap? = recaps[id].also { reads += "recap $id" }

    override suspend fun owed(): List<PostMergeSteps> {
        reads += "owed"
        return owed.invoke()
    }

    override suspend fun issueBody(repo: String, number: Long): String = body()

    override suspend fun prBody(repo: String, number: Long): String = body()

    override suspend fun syncPr(repo: String, number: Long): UpNextPr? {
        reads += "sync $number"
        return sync()
    }

    override suspend fun launchFacts(): LaunchFacts {
        reads += "facts"
        return facts()
    }

    override suspend fun start(items: List<UpNextItem>, choice: StartChoice?, queue: Boolean): Written<UpNextStartResult> {
        val how = listOfNotNull(choice?.provider?.value, choice?.model, choice?.effort, "queue".takeIf { queue })
        writes += (listOf("start", items.joinToString(",") { it.number.toString() }) + how).joinToString(" ")
        return start(items)
    }

    override suspend fun mergePr(
        repo: String,
        number: Long,
        confirmed: MergeConfirmation,
        method: MergeMethod?,
        deleteBranch: Boolean,
    ): Written<PrMergeAnswer> {
        writes += "merge $number ${confirmed.headSha} ${method ?: "default"} $deleteBranch"
        return merge(confirmed)
    }

    override suspend fun fixPr(repo: String, number: Long): Written<Session> = begin().also { writes += "fix $number" }

    override suspend fun rebasePr(repo: String, number: Long): Written<Unit> = done().also { writes += "rebase $number" }

    override suspend fun commandPr(
        repo: String,
        number: Long,
        command: DependabotCommandBody.Command,
        dependency: String?,
    ): Written<Unit> = done().also { writes += "$command $number ${dependency ?: "this"}" }

    override suspend fun defaultBranch(repo: String): String = branch()

    override suspend fun create(request: CreateSessionRequest): Written<CreateSessionResult> {
        created += request
        return create.invoke()
    }

    override suspend fun spawnHeld(id: String): Written<Session> = begin().also { writes += "spawn $id" }

    var update: suspend () -> Written<Boolean> = { Written.Done(true) }
    val updated = mutableListOf<CreateSessionRequest>()
    var branches: suspend (String) -> BranchListing = { BranchListing(listOf("main", "trunk"), "main", "trunk") }

    override suspend fun updateHeld(id: String, request: CreateSessionRequest): Written<Boolean> {
        writes += "update $id"
        updated += request
        return update()
    }

    override suspend fun branches(repo: String): BranchListing = branches.invoke(repo)

    override suspend fun discardHeld(id: String): Written<Unit> = done().also { writes += "discard $id" }

    override suspend fun restore(id: String): Written<Session> = begin().also { writes += "restore $id" }

    override suspend fun tickStep(id: String, step: String, done: Boolean): Written<Unit> =
        done().also { writes += "tick $id $step $done" }

    override suspend fun dismissSteps(id: String): Written<Unit> = done().also { writes += "dismiss $id" }

    var prompt: suspend () -> Written<String> = { Written.Done("do the steps") }
    var handOff: suspend () -> Written<Unit> = { Written.Done(Unit) }

    override suspend fun owedPrompt(id: String): Written<String> = prompt().also { reads += "prompt $id" }

    override suspend fun handOff(id: String): Written<Unit> = handOff.invoke().also { writes += "hand off $id" }

    override suspend fun saveFilter(patch: IssueFilterSettingsPatch): Written<IssueFilterSettings?> =
        save(patch).also { writes += "filter" }
}

fun offline(): Nothing = throw ServerProblemException(ServerProblem.Unreachable)
