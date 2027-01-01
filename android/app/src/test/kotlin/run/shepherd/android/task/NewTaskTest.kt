package run.shepherd.android.task

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueListing
import run.shepherd.android.api.models.Placement
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.SpawnPhase
import run.shepherd.android.api.models.SpawnProgressEvent
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.herd.session
import run.shepherd.android.machines.MAC
import run.shepherd.android.machines.MachineRefusal
import run.shepherd.android.machines.derivation
import run.shepherd.android.machines.mac
import run.shepherd.android.machines.previewOf
import run.shepherd.android.machines.refusedPreview
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.StartProblem
import run.shepherd.android.server.StartResult
import run.shepherd.android.server.TaskServer
import run.shepherd.android.server.UploadException
import run.shepherd.android.server.UploadProblem

/** `NewSessionSubmissionTests.swift`, the submission cases of `ComposeKeymapCoreTests.swift`, and the retries. */
@OptIn(ExperimentalCoroutinesApi::class)
class NewTaskTest {
    @get:Rule val folder = TemporaryFolder()

    private data class Create(val request: CreateSessionRequest, val spawnId: String, val key: String)

    private inner class Server : TaskServer {
        var repos: suspend () -> List<Repo> = { listOf(repo("a", 2), repo("b", 1)) }
        var global: Settings = globalSettings()
        var usage: UsageLimits = usageLimits(null, null)
        var config: suspend (String) -> RepoConfig = { repoConfig() }
        var branches: suspend (String) -> BranchListing = { branchListing("main", "dev") }
        var status = BranchStatus(0, 0, false, false, false)
        var issues = IssueListing(null, null, emptyList(), null)
        var firstCommit: suspend () -> Unit = {}
        var upload: suspend () -> String = { "/s/${++uploads}" }
        var uploads = 0
        val creates = mutableListOf<Create>()
        var answer: suspend () -> StartResult = { StartResult.Started(session("new")) }

        override suspend fun repos() = this.repos.invoke()

        override suspend fun settings() = global

        override suspend fun limits() = usage

        override suspend fun repoConfig(repo: String) = config(repo)

        override suspend fun branches(repo: String) = this.branches.invoke(repo)

        override suspend fun branchStatus(repo: String, branch: String) = status

        override suspend fun issues(repo: String) = this.issues

        override suspend fun createFirstCommit(repo: String, branch: String) = firstCommit()

        override suspend fun create(request: CreateSessionRequest, spawnId: String, key: String): StartResult {
            creates += Create(request, spawnId, key)
            assertEquals(key, disk.attempt?.key, "on the disk before it is sent")
            return answer()
        }

        override suspend fun upload(file: File, name: String, type: String?, onProgress: (Long) -> Unit) = upload()
    }

    /** Without other machines, unless a test says otherwise. */
    private class Machines : MachineServer {
        var onPreview: suspend (PlacementRequest) -> PlacementPreview? = { null }
        var onDerive: suspend (RequirementsDeriveRequest) -> RequirementsDerivation = { derivation("""{"status":"derived","requirements":["xcode"]}""") }

        override suspend fun preview(request: PlacementRequest) = onPreview(request)

        override suspend fun derive(request: RequirementsDeriveRequest) = onDerive(request)
    }

    private val server = Server()
    private val machines = Machines()
    private val shapes = FakeShapes()
    private var disk = TaskDraft()
    private val listed = mutableListOf<Session>()
    private val spawns = MutableSharedFlow<SpawnProgressEvent>(extraBufferCapacity = 8)
    private var ids = 0

    private fun TestScope.task(from: TaskDraft = TaskDraft()): NewTask {
        disk = from
        val task =
            NewTask(
                server = server,
                machines = machines,
                shapes = shapes,
                saved = from,
                save = { disk = it },
                saveDurably = { disk = it },
                files = File(folder.root, "files"),
                sessions = { listed },
                list = { listed += it },
                spawns = spawns,
                scope = backgroundScope,
                io = StandardTestDispatcher(testScheduler),
                now = { 1_000 },
                newId = { "id${++ids}" },
            )
        task.enter()
        pass(200)
        return task
    }

    private fun TestScope.pass(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    private fun TestScope.start(task: NewTask, force: Boolean = false) {
        task.start(force)
        runCurrent()
    }

    private fun failed(problem: StartProblem): suspend () -> StartResult = { StartResult.Failed(problem) }

    private fun NewTask.problem() = (outcome as? Outcome.Failed)?.problem

    private val issue =
        Issue(number = 7, title = "Fix it", body = "now", url = "https://x/7", labels = emptyList(), createdAt = 0, assignees = emptyList())

    @Test
    fun `a new task starts out with the repo used last and its defaults`() = runTest {
        server.config = { repoConfig("codex", "gpt-5.5", "low", planGate = true) }
        val task = task()
        assertEquals("/repos/a" to "main", task.draft.repo to task.baseBranch)
        assertEquals(RunSelection(AgentProvider.codex, "gpt-5.5", "low"), task.run)
        assertEquals(true to false, task.planGate to task.autopilot)
        assertEquals(Blocker.EmptyPrompt, task.blocker)
        task.write("do it")
        start(task)
        val sent = server.creates.single().request
        assertEquals(CreateSessionRequest("/repos/a", "main", "do it", agentProvider = AgentProvider.codex, model = "gpt-5.5", effort = Effort.low), sent)
    }

    @Test
    fun `a started task opens and leaves an empty draft`() = runTest {
        val task = task()
        task.write("do it")
        task.attach(listOf(Picked("photo.jpg")))
        runCurrent()
        start(task)
        assertEquals(Outcome.Started("new"), task.outcome)
        assertEquals(listOf("new"), listed.map { it.id })
        assertEquals(listOf("/s/1") to listOf("photo.jpg"), server.creates.single().request.run { images to attachmentNames })
        assertEquals(TaskDraft(repo = "/repos/a") to TaskDraft(repo = "/repos/a"), task.draft to disk)
        assertEquals(emptyList(), task.attachments.rows)
        assertEquals(emptyList(), File(folder.root, "files").list().orEmpty().toList())
    }

    @Test
    fun `two quick taps start one task`() = runTest {
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        val task = task()
        task.write("do it")
        task.start()
        task.start()
        assertEquals(Blocker.Starting, task.blocker)
        runCurrent()
        task.start(force = true)
        // Nothing changes under a start.
        task.write("something else")
        task.pickRepo("/repos/b")
        task.discard()
        runCurrent()
        assertEquals(1, server.creates.size)
        assertEquals("do it" to "/repos/a", task.draft.prompt to task.draft.repo)
        answer.complete(StartResult.Started(session("new")))
        runCurrent()
        assertEquals(listOf("new"), listed.map { it.id })
    }

    @Test
    fun `a held task is shown as held, once`() = runTest {
        val held = HeldTask(held = true, id = "h", count = 1, reason = HeldReason.usage)
        server.answer = { StartResult.Held(held) }
        val task = task()
        task.write("do it")
        start(task)
        assertEquals(Outcome.Held(held), task.outcome)
        assertEquals(emptyList(), listed)
        assertFalse(disk.hasContent)
        task.leave()
        task.enter()
        assertEquals(Outcome.Held(held), task.outcome, "a rotation doesn't take the notice away")
        task.close()
        assertNull(task.outcome)
    }

    @Test
    fun `a refused start keeps everything and gets a new key`() = runTest {
        server.answer = failed(StartProblem.Refused("base ref not found"))
        val task = task()
        task.write("do it")
        task.attach(listOf(Picked("photo.jpg")))
        runCurrent()
        start(task)
        assertEquals(StartProblem.Refused("base ref not found"), task.problem())
        assertEquals("do it" to listOf("/s/1"), task.draft.prompt to task.draft.attachments.map { it.path })
        assertNull(disk.attempt)
        start(task)
        val (first, second) = server.creates
        assertNotEquals(first.key, second.key)
        assertEquals(first.request, second.request)
    }

    @Test
    fun `a start that was cut off gets a new key and keeps its warning`() = runTest {
        server.answer = failed(StartProblem.Interrupted)
        val task = task()
        task.write("do it")
        start(task)
        assertNull(disk.attempt)
        task.write("do that")
        assertEquals(StartProblem.Interrupted, task.problem())
        start(task)
        assertNotEquals(server.creates[0].key, server.creates[1].key)
    }

    @Test
    fun `an edit answers a refusal but not a start that may have happened`() = runTest {
        val task = task()
        task.write("do it")
        server.answer = failed(StartProblem.Refused("base ref not found"))
        start(task)
        task.pickBaseBranch("dev")
        assertNull(task.outcome)
        server.answer = failed(StartProblem.MayHaveStarted)
        start(task)
        task.write("do that")
        assertEquals(StartProblem.MayHaveStarted, task.problem())
    }

    @Test
    fun `an attempt without a clear answer is repeated exactly`() = runTest {
        for (problem in listOf(StartProblem.MayHaveStarted, StartProblem.NotReached(ServerProblem.Unreachable))) {
            server.creates.clear()
            server.answer = failed(problem)
            val task = task()
            task.write("do it")
            start(task)
            assertEquals(problem, task.problem())
            // Even if the repo's defaults are others by now.
            server.config = { repoConfig("codex") }
            task.load()
            runCurrent()
            start(task)
            assertEquals(2, server.creates.size)
            assertEquals(server.creates[0], server.creates[1])
        }
    }

    @Test
    fun `an edited task is a new one`() = runTest {
        server.answer = failed(StartProblem.MayHaveStarted)
        val edits =
            listOf<NewTask.() -> Unit>(
                { write("do that") },
                { pickModel("sonnet") },
                { pickBaseBranch("dev") },
                { pickPlanGate(true) },
                { attach(listOf(Picked("a"))) },
            )
        for (edit in edits) {
            server.creates.clear()
            val task = task()
            task.write("do it")
            start(task)
            task.edit()
            runCurrent()
            assertEquals(StartProblem.MayHaveStarted, task.problem(), "the warning stays")
            start(task)
            assertEquals(2, server.creates.map { it.key }.toSet().size)
        }
    }

    @Test
    fun `a start the app didn't survive may have worked and can't work twice`() = runTest {
        server.answer = { CompletableDeferred<StartResult>().await() }
        val before = task()
        before.write("do it")
        start(before)
        server.answer = { StartResult.Started(session("new")) }
        val after = task(disk)
        assertEquals(StartProblem.MayHaveStarted, after.problem())
        assertTrue(after.restored)
        assertNull(after.blocker)
        start(after)
        assertEquals(server.creates[0], server.creates[1])
        assertEquals(Outcome.Started("new"), after.outcome)
    }

    @Test
    fun `an unfinished or failed upload blocks the start`() = runTest {
        val upload = CompletableDeferred<String>()
        server.upload = { upload.await() }
        val task = task()
        task.write("do it")
        task.attach(listOf(Picked("photo.jpg")))
        assertEquals(Blocker.Uploading, task.blocker)
        runCurrent()
        start(task)
        assertEquals(emptyList(), server.creates)
        upload.completeExceptionally(UploadException(UploadProblem.Refused("no")))
        runCurrent()
        assertEquals(Blocker.UploadFailed, task.blocker)
        start(task)
        assertEquals(emptyList(), server.creates)
        server.upload = { "/s/2" }
        task.attachments.retry(task.attachments.rows.single().id)
        runCurrent()
        start(task)
        assertEquals(listOf("/s/2"), server.creates.single().request.images)
    }

    @Test
    fun `files the server no longer has are uploaded again`() = runTest {
        server.answer = failed(StartProblem.Refused("attachment does not exist", invalid = true))
        val task = task()
        task.write("do it")
        task.attach(listOf(Picked("photo.jpg")))
        runCurrent()
        start(task)
        assertNull(task.blocker, "uploaded a second time")
        start(task)
        assertEquals(listOf(listOf("/s/1"), listOf("/s/2")), server.creates.map { it.request.images })
    }

    @Test
    fun `a likely hold offers both ways`() = runTest {
        server.global = globalSettings(hold = true)
        server.usage = usageLimits(95.0, 10.0)
        val task = task()
        task.write("do it")
        assertTrue(task.holdLikely)
        task.pickProvider(AgentProvider.codex)
        assertFalse(task.holdLikely)
        task.pickProvider(AgentProvider.claude)
        start(task, force = true)
        assertEquals(true, server.creates.single().request.force)
    }

    @Test
    fun `progress belongs to this start only`() = runTest {
        server.answer = { CompletableDeferred<StartResult>().await() }
        val task = task()
        task.write("do it")
        start(task)
        val id = server.creates.single().spawnId
        spawns.tryEmit(SpawnProgressEvent("another", SpawnPhase.agent, 0, emptyList()))
        runCurrent()
        assertEquals(Starting(id, 1_000), task.starting)
        spawns.tryEmit(SpawnProgressEvent(id, SpawnPhase.worktree, 0, emptyList()))
        runCurrent()
        assertEquals(SpawnPhase.worktree, task.starting?.phase)
    }

    @Test
    fun `a session that starts after the operator left doesn't open later`() = runTest {
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        val task = task()
        task.write("do it")
        start(task)
        task.leave()
        answer.complete(StartResult.Started(session("new")))
        runCurrent()
        assertNull(task.outcome)
        assertEquals(listOf("new"), listed.map { it.id })
        task.enter()
        assertFalse(task.restored)
    }

    @Test
    fun `a session on another machine isn't opened here`() = runTest {
        val host = SessionHost("m2", "Studio", InstancePlatform.entries.first())
        server.answer = { StartResult.Started(session("new").copy(host = host)) }
        val task = task()
        task.write("do it")
        start(task)
        assertEquals(Outcome.Elsewhere("Studio"), task.outcome)
        assertEquals(emptyList(), listed)
    }

    @Test
    fun `another repo brings its own defaults, and picks stay`() = runTest {
        server.config = { if (it == "/repos/b") repoConfig("codex", planGate = true) else repoConfig() }
        server.branches = { if (it == "/repos/b") branchListing("trunk") else branchListing("main", "dev") }
        val task = task()
        task.link(issue, "Work on issue #7")
        task.pickBaseBranch("dev")
        task.pickEffort("low")
        task.pickRepo("/repos/b")
        assertEquals(null to null, task.planGate to task.baseBranch)
        assertEquals(Blocker.Loading, task.blocker)
        runCurrent()
        assertEquals(RunSelection(AgentProvider.codex, "gpt-6-astra", "low"), task.run)
        assertEquals(true to "trunk", task.planGate to task.baseBranch)
        assertEquals(null to "", task.draft.issue to task.draft.prompt)
        task.pickPlanGate(false)
        task.pickRepo("/repos/a")
        runCurrent()
        assertEquals(false, task.planGate)
    }

    @Test
    fun `a late answer about another repo changes nothing`() = runTest {
        val late = CompletableDeferred<BranchListing>()
        server.branches = { if (it == "/repos/a") late.await() else branchListing("trunk") }
        val task = task()
        task.pickRepo("/repos/b")
        runCurrent()
        late.complete(branchListing("main"))
        runCurrent()
        assertEquals("trunk", task.baseBranch)
    }

    @Test
    fun `a base picked while the branches load stays`() = runTest {
        val listing = CompletableDeferred<BranchListing>()
        server.branches = { listing.await() }
        val task = task()
        task.pickBaseBranch("feature")
        listing.complete(branchListing("main"))
        runCurrent()
        assertEquals("feature", task.baseBranch)
    }

    @Test
    fun `an issue fills the prompt unless something is written`() = runTest {
        val task = task()
        task.link(issue, "Work on issue #7")
        assertEquals("Work on issue #7", task.draft.prompt)
        task.unlink()
        assertEquals("", task.draft.prompt)
        task.write("only the first half")
        task.link(issue, "Work on issue #7")
        assertEquals("only the first half", task.draft.prompt)
        task.write("")
        assertNull(task.blocker, "the issue says enough")
        start(task)
        assertEquals("Work on issue #7" to 7L, server.creates.single().request.run { prompt to issueRef?.number })
    }

    @Test
    fun `a proposed task replaces the draft and stays in its repo`() = runTest {
        val task = task(TaskDraft(prompt = "old", repo = "/repos/b", planGate = true))
        task.propose(TaskDraft(prompt = "Review #4", repo = "/repos/a", baseBranch = "dev", planGate = false))
        runCurrent()
        task.enter()
        pass(200)
        assertEquals(TaskDraft(prompt = "Review #4", repo = "/repos/a", repoPicked = true, baseBranch = "dev", planGate = false), disk)
        start(task)
        val request = server.creates.single().request
        assertEquals(listOf("/repos/a", "dev", "Review #4", false), request.run { listOf(repoPath, baseBranch, prompt, planGateEnabled) })
    }

    @Test
    fun `a proposal doesn't touch a start that is under way`() = runTest {
        val task = task()
        task.write("first")
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        start(task)
        task.propose(TaskDraft(prompt = "second", repo = "/repos/b"))
        assertEquals("first", task.draft.prompt)
        answer.complete(StartResult.Started(session("new")))
    }

    @Test
    fun `issues GitHub didn't deliver are not an empty list`() = runTest {
        server.issues = IssueListing(null, null, emptyList(), null, error = "rate limited")
        val task = task()
        task.loadIssues()
        runCurrent()
        assertTrue(task.issuesFailed)
        server.issues = IssueListing(null, null, listOf(issue), null)
        task.loadIssues()
        runCurrent()
        assertFalse(task.issuesFailed)
        assertEquals(listOf(issue), task.issues.value)
    }

    @Test
    fun `an empty repo needs a first commit`() = runTest {
        server.branches = { branchListing() }
        server.firstCommit = { throw RefusedException("no git identity") }
        val task = task()
        task.write("do it")
        assertEquals(Blocker.BaseMissing, task.blocker)
        task.repair()
        assertEquals(Blocker.Repairing, task.blocker)
        runCurrent()
        assertEquals(StartProblem.Refused("no git identity"), task.repairProblem)
        server.firstCommit = { server.branches = { branchListing("main") } }
        task.repair()
        runCurrent()
        assertNull(task.repairProblem)
        assertNull(task.blocker)
    }

    @Test
    fun `defaults that can't be read are named, and nothing is made up`() = runTest {
        server.config = { throw ServerProblemException(ServerProblem.ServerFailure(500)) }
        val task = task()
        task.write("do it")
        assertEquals(ServerProblem.ServerFailure(500), task.config.problem)
        assertNull(task.planGate)
        assertNull(task.blocker)
        start(task)
        assertNull(server.creates.single().request.agentProvider)
    }

    @Test
    fun `without repos there is nothing to start in`() = runTest {
        server.repos = { throw ServerProblemException(ServerProblem.Unreachable) }
        val task = task()
        task.write("do it")
        assertEquals(ServerProblem.Unreachable to Blocker.NoRepo, task.repos.problem to task.blocker)
        server.repos = { listOf(repo("a")) }
        task.load()
        runCurrent()
        assertNull(task.repos.problem)
        assertEquals("/repos/a" to "do it", task.draft.repo to task.draft.prompt)
    }

    @Test
    fun `a picked repo stays although nothing is written yet`() = runTest {
        for (picked in listOf("/repos/a", "/repos/b")) {
            val task = task()
            task.pickRepo(picked)
            listed.clear()
            listed += session("s").copy(repoPath = if (picked == "/repos/a") "/repos/b" else "/repos/a")
            task.load()
            runCurrent()
            assertEquals(picked, task.draft.repo)
        }
    }

    @Test
    fun `a restored draft keeps its repo while there is one`() = runTest {
        val task = task(TaskDraft("half a thought", "/repos/b", model = "sonnet"))
        assertTrue(task.restored)
        assertEquals("/repos/b", task.draft.repo)
        assertEquals("sonnet", task.run.model)
        task.discard()
        assertFalse(task.restored)
        assertEquals("" to null, task.draft.prompt to disk.model)
        val moved = task(TaskDraft("half a thought", "/repos/gone", baseBranch = "x"))
        assertEquals(Triple("/repos/a", "main", "half a thought"), moved.draft.run { Triple(repo, moved.baseBranch, prompt) })
    }

    @Test
    fun `an ended sign-in keeps draft and key`() = runTest {
        server.answer = failed(StartProblem.SignInExpired)
        val task = task()
        task.write("do it")
        start(task)
        assertIs<Outcome.Failed>(task.outcome)
        assertEquals("do it" to server.creates.single().key, disk.prompt to disk.attempt?.key)
    }

    // Where it runs (`RunOnModelTests.swift`).

    private val xcode = MachineRefusal("no_suitable_machine", "no", missing = listOf(MachineRefusal.Missing("xcode")))

    @Test
    fun `a task that needs Xcode goes to the Mac, which is known before it starts`() = runTest {
        machines.onPreview = {
            if (it.requirements == null) previewOf(derive = true)
            else previewOf(MAC, """["xcode"]""", "requirements", derive = true, extra = ""","withoutCheckout":["mac"]""")
        }
        val task = task()
        task.write("Fix the Xcode build")
        assertEquals(Blocker.RequirementsPending, task.blocker, "nothing starts before the answer")
        task.start()
        pass(1_200)
        assertNull(task.blocker)
        assertEquals(Placement.Basis.requirements to "MacBook", task.runOn.preview?.placement?.run { basis to target.name })
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        start(task)
        assertEquals("MacBook" to true, task.starting?.run { machine to clones })
        val request = server.creates.single().request
        assertEquals(listOf(Capability.xcode) to null, request.requirements to request.target, "the server chooses again")
        answer.complete(StartResult.Started(session("new").copy(host = mac)))
        runCurrent()
        assertEquals(Outcome.Elsewhere("MacBook"), task.outcome)
    }

    @Test
    fun `when no machine fits nothing starts and the draft stays`() = runTest {
        machines.onPreview = { refusedPreview("""{"code":"no_suitable_machine","error":"no","missing":["xcode"]}""") }
        server.answer = failed(StartProblem.Refused("no", machine = xcode))
        val task = task()
        task.write("Fix the Xcode build")
        assertEquals(xcode, task.runOn.preview?.refusal?.let(::MachineRefusal))
        val before = task.draft
        start(task)
        assertEquals(xcode, (task.problem() as StartProblem.Refused).machine)
        assertEquals(before to before, task.draft to disk)
        assertEquals(emptyList(), listed)
    }

    @Test
    fun `a question about the task blocks the start until it is answered`() = runTest {
        machines.onPreview = { previewOf(derive = true) }
        machines.onDerive = { derivation("""{"status":"unclear","options":[["xcode"],[]]}""") }
        val task = task()
        task.write("Fix the app")
        pass(1_000)
        assertEquals(Blocker.RequirementsUnclear, task.blocker)
        task.require(listOf(Capability.xcode))
        assertNull(task.blocker)
        start(task)
        assertEquals(listOf(Capability.xcode), server.creates.single().request.requirements)
    }

    @Test
    fun `a picked machine is named, also after the app was gone`() = runTest {
        machines.onPreview = { previewOf() }
        val before = task()
        before.write("do it")
        before.pickMachine(mac)
        machines.onPreview = { throw ServerProblemException(ServerProblem.Unreachable) }
        server.answer = failed(StartProblem.MayHaveStarted)
        val task = task(disk)
        start(task)
        assertEquals("mac", server.creates.single().request.target?.instanceId)
        assertEquals(Outcome.Failed(StartProblem.MayHaveStarted, "MacBook"), task.outcome)
        assertEquals(Outcome.Failed(StartProblem.MayHaveStarted, "MacBook"), task(disk).outcome)
        task.pickMachine(null)
        machines.onPreview = { previewOf() }
        task.load()
        pass(200)
        start(task)
        assertNull(server.creates.last().request.target)
    }

    @Test
    fun `the usage hold is this server's`() = runTest {
        server.global = globalSettings(hold = true)
        server.usage = usageLimits(95.0, 10.0)
        machines.onPreview = { previewOf() }
        val task = task()
        task.write("do it")
        assertTrue(task.holdLikely)
        task.pickMachine(mac)
        assertFalse(task.holdLikely)
    }

    // What it is for, and sharpening it (`ComposeShapeCoreTests.swift`).

    @Test
    fun `a round is about this task and its brief takes the prompt's place`() = runTest {
        for (mode in listOf(TaskMode.Code, TaskMode.Epic)) {
            shapes.onShape = { shapeRound(questions = "") }
            val task = task()
            task.write("Rough prompt")
            task.pickMode(mode)
            task.shape()
            runCurrent()
            assertEquals("Rough prompt" to "/repos/a", shapes.requests.last().run { prompt to repoPath })
            assertEquals("Rough prompt", task.draft.prompt, "a round changes nothing yet")
            task.useBrief()
            runCurrent()
            assertEquals("Brief" to mode, task.draft.prompt to task.mode)
            assertFalse(task.shaping.visible)
        }
    }

    @Test
    fun `the original and the edited brief both stay`() = runTest {
        shapes.onShape = { shapeRound(questions = "") }
        val first = task()
        first.write("Rough prompt\n")
        first.shape()
        runCurrent()
        first.useBrief()
        runCurrent()
        first.write("Brief, edited")
        val task = task(disk)
        task.swapPrompt()
        assertEquals("Rough prompt\n" to KeptPrompt("Brief, edited", brief = true, accepted = "Brief"), task.draft.run { prompt to kept })
        task.swapPrompt()
        assertEquals("Brief, edited" to KeptPrompt("Rough prompt\n", brief = false, accepted = "Brief"), disk.run { prompt to kept })
        start(task)
        assertNull(disk.kept)
    }

    @Test
    fun `a second round keeps what the operator wrote last`() = runTest {
        shapes.onShape = { shapeRound(questions = "") }
        fun TestScope.accepted(task: NewTask, brief: String) {
            shapes.onBrief = { brief }
            task.shape()
            runCurrent()
            task.useBrief()
            runCurrent()
        }
        for ((written, original) in
            listOf(
                // An untouched brief, also one that was swapped away and back, is not the operator's.
                null to "Rough prompt",
                "Something else entirely" to "Something else entirely",
                "First brief, edited" to "First brief, edited",
            )) {
            val first = task()
            first.write("Rough prompt")
            accepted(first, "First brief")
            first.swapPrompt()
            first.swapPrompt()
            if (written != null) first.write(written)
            val task = task(disk)
            accepted(task, "Second brief")
            assertEquals("Second brief" to original, disk.run { prompt to kept?.text })
            task.swapPrompt()
            assertEquals(original, task.draft.prompt)
        }
    }

    @Test
    fun `a round ends with what it was about`() = runTest {
        val changes =
            listOf<NewTask.() -> Unit>(
                { write("something else") },
                { pickRepo("/repos/b") },
                { pickProvider(AgentProvider.codex) },
                { pickModel("sonnet") },
                { pickMode(TaskMode.Epic) },
                { discardShaping() },
                { start() },
            )
        for (change in changes) {
            val task = task()
            task.write("Rough prompt")
            task.shape()
            runCurrent()
            task.pickBaseBranch("dev")
            assertTrue(task.shaping.round != null, "the branch has nothing to do with it")
            task.change()
            assertFalse(task.shaping.visible)
            runCurrent()
        }
    }

    @Test
    fun `a hint shows where shaping could help, and only there`() = runTest {
        val asked = mutableListOf<String>()
        shapes.onHint = { asked += it; true }
        val task = task()
        val text = "Change the cache in store.ts to use a Map instead"
        task.pickMode(TaskMode.Research)
        task.write(text)
        pass(2_000)
        assertEquals(emptyList(), asked)
        task.pickMode(TaskMode.Epic)
        pass(1_500)
        assertTrue(task.coached)
        assertEquals(text, task.draft.prompt)
        task.shape()
        assertFalse(task.coached)
        task.discardShaping()
        assertTrue(task.coached)
        task.leave()
        assertFalse(task.coached)
        assertEquals(listOf(text), asked)
    }
}
