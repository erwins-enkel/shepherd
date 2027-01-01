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
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedOptions
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DefaultCodexSpeed
import run.shepherd.android.api.models.DiagnosticsSnapshot
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.EpicListing
import run.shepherd.android.api.models.EpicSummary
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
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.SlashCommand
import run.shepherd.android.api.models.SpawnPhase
import run.shepherd.android.api.models.SpawnProgressEvent
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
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
import run.shepherd.android.server.Written
import run.shepherd.android.speed.SpeedChoices
import run.shepherd.android.speed.SpeedServer

/** `NewSessionSubmissionTests.swift`, the submission cases of `ComposeKeymapCoreTests.swift`, and the retries. */
@OptIn(ExperimentalCoroutinesApi::class)
class NewTaskTest {
    @get:Rule val folder = TemporaryFolder()

    private data class Create(val request: CreateSessionRequest, val spawnId: String, val key: String)

    private inner class Server(val files: String = "files") : TaskServer {
        var disk = TaskDraft()
        var repos: suspend () -> List<Repo> = { listOf(repo("a", 2), repo("b", 1)) }
        var global: Settings = globalSettings()
        var onSettings: suspend () -> Settings = { global }
        var usage: UsageLimits = usageLimits(null, null)
        var onDiagnostics: suspend () -> DiagnosticsSnapshot = { diagnosticsOf(codex = null) }
        var config: suspend (String) -> RepoConfig = { repoConfig() }
        var branches: suspend (String) -> BranchListing = { branchListing("main", "dev") }
        var status = BranchStatus(0, 0, false, false, false)
        var issues = IssueListing(null, null, emptyList(), null)
        var onEpics: suspend () -> EpicListing = { EpicListing(emptyList(), emptyList()) }
        var onCommands: suspend (String, AgentProvider) -> List<SlashCommand> = { _, _ -> emptyList() }
        var firstCommit: suspend () -> Unit = {}
        var upload: suspend () -> String = { "/s/${++uploads}" }
        var uploads = 0
        val creates = mutableListOf<Create>()
        var answer: suspend () -> StartResult = { StartResult.Started(session("new")) }

        override suspend fun repos() = this.repos.invoke()

        override suspend fun settings() = onSettings()

        override suspend fun limits() = usage

        override suspend fun diagnostics() = onDiagnostics()

        override suspend fun repoConfig(repo: String) = config(repo)

        override suspend fun branches(repo: String) = this.branches.invoke(repo)

        override suspend fun branchStatus(repo: String, branch: String) = status

        override suspend fun issues(repo: String) = this.issues

        override suspend fun epics(repo: String) = onEpics()

        override suspend fun commands(repo: String, provider: AgentProvider) = onCommands(repo, provider)

        override suspend fun createFirstCommit(repo: String, branch: String) = firstCommit()

        override suspend fun create(request: CreateSessionRequest, spawnId: String, key: String): StartResult {
            creates += Create(request, spawnId, key)
            assertEquals(key, disk.attempt?.key, "on the disk before it is sent")
            return answer()
        }

        val cancels = mutableListOf<String>()
        var onCancel: suspend () -> Boolean = { true }

        override suspend fun cancel(spawnId: String): Boolean {
            cancels += spawnId
            return onCancel()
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

    private class Speeds : SpeedServer {
        var onSave: suspend (CodexSpeed) -> Written<CodexSpeed> = { Written.Done(it) }

        override suspend fun options(id: String?) = SpeedChoices.Open(CodexSpeedOptions(null))

        override suspend fun save(id: String?, speed: CodexSpeed) = onSave(speed)
    }

    private val server = Server()
    private val speeds = Speeds()
    private val machines = Machines()
    private val shapes = FakeShapes()
    private var disk by server::disk
    private val listed = mutableListOf<Session>()
    private val spawns = MutableSharedFlow<SpawnProgressEvent>(extraBufferCapacity = 8)
    private var ids = 0

    private fun TestScope.task(from: TaskDraft = TaskDraft(), server: Server = this@NewTaskTest.server): NewTask {
        server.disk = from
        val task =
            NewTask(
                server = server,
                machines = machines,
                shapes = shapes,
                speeds = speeds,
                saved = from,
                save = { server.disk = it },
                saveDurably = { server.disk = it },
                files = File(folder.root, server.files),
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
    fun `the default speed is offered for Codex on a server that has one`() = runTest {
        val old = task()
        old.pickProvider(AgentProvider.codex)
        assertNull(old.defaultSpeedShown)
        server.global = server.global.copy(defaultCodexSpeed = DefaultCodexSpeed.fast)
        val task = task()
        assertNull(task.defaultSpeedShown, "Claude has no speed")
        task.pickProvider(AgentProvider.codex)
        assertEquals(CodexSpeed.fast, task.defaultSpeedShown?.value)
    }

    @Test
    fun `the default speed is saved without the screen and follows the server`() = runTest {
        server.global = server.global.copy(defaultCodexSpeed = DefaultCodexSpeed.codex)
        val task = task()
        task.defaultSpeed.load()
        val answer = CompletableDeferred<Written<CodexSpeed>>()
        speeds.onSave = { answer.await() }
        task.pickDefaultSpeed(CodexSpeed.fast)
        runCurrent()
        task.leave()
        answer.complete(Written.Done(CodexSpeed.fast))
        runCurrent()
        assertEquals(CodexSpeed.fast, task.defaultSpeed.value)
        speeds.onSave = { Written.Offline }
        task.pickDefaultSpeed(CodexSpeed.codex)
        runCurrent()
        assertEquals(CodexSpeed.fast to words(R.string.codex_speed_save_failed), task.defaultSpeed.value to task.defaultSpeed.failure)
        // Someone chose again in the web app.
        task.enter()
        pass(200)
        assertEquals(CodexSpeed.codex to null, task.defaultSpeed.value to task.defaultSpeed.failure)
    }

    @Test
    fun `settings read before a save ended say nothing about the default speed`() = runTest {
        server.global = server.global.copy(defaultCodexSpeed = DefaultCodexSpeed.codex)
        val task = task()
        task.defaultSpeed.load()
        suspend fun saveDuringRead(answer: Written<CodexSpeed>, speed: CodexSpeed) {
            val old = server.global
            val read = CompletableDeferred<Settings>()
            server.onSettings = { read.await() }
            task.enter()
            runCurrent()
            speeds.onSave = { answer }
            task.pickDefaultSpeed(speed)
            runCurrent()
            read.complete(old)
            pass(200)
        }
        saveDuringRead(Written.Done(CodexSpeed.fast), CodexSpeed.fast)
        assertEquals(CodexSpeed.fast, task.defaultSpeed.value)
        saveDuringRead(Written.Offline, CodexSpeed.codex)
        assertEquals(CodexSpeed.fast to words(R.string.codex_speed_save_failed), task.defaultSpeed.value to task.defaultSpeed.failure)
    }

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
    fun `an effort after the plan is sent only for code with a plan gate`() = runTest {
        server.global = globalSettings(effort = "max", execution = "medium")
        server.answer = failed(StartProblem.Refused("no"))
        val task = task()
        task.write("do it")
        fun sent(): Effort? {
            start(task)
            return server.creates.last().request.executionEffort
        }
        assertNull(sent())
        task.pickPlanGate(true)
        assertEquals(Effort.medium, sent())
        assertEquals(Effort.max, server.creates.last().request.effort)
        task.pickExecutionEffort("default")
        assertNull(sent())
        task.pickExecutionEffort("low")
        assertEquals(Effort.low, sent())
        task.pickMode(TaskMode.Research)
        assertNull(sent())
    }

    @Test
    fun `a sandbox is sent only when it was picked`() = runTest {
        server.config = { repoConfig(sandbox = "autonomous") }
        server.answer = failed(StartProblem.Refused("no"))
        val task = task()
        task.write("do it")
        assertEquals(SandboxProfile.autonomous to null, task.inheritedSandbox to task.sandbox)
        start(task)
        assertNull(server.creates.last().request.sandboxProfile)
        task.pickSandbox(SandboxProfile.trusted)
        start(task)
        assertEquals(SandboxProfile.trusted, server.creates.last().request.sandboxProfile)
        task.pickSandbox(SandboxProfile.autonomous)
        task.pickMode(TaskMode.Research)
        assertEquals(SandboxProfile.standard to SandboxProfile.standard, task.inheritedSandbox to task.sandbox)
        start(task)
        assertEquals(SandboxProfile.standard, server.creates.last().request.sandboxProfile)
    }

    @Test
    fun `Codex stands in for a Claude that would be held back`() = runTest {
        server.onDiagnostics = { diagnosticsOf() }
        server.global = globalSettings(hold = true)
        server.usage = usageLimits(90.0, null)
        val task = task()
        assertEquals(AgentProvider.codex to true, task.run.provider to task.providerSuggested)
        assertFalse(task.holdLikely)
        // Not where the operator wants a sandbox: Codex would run without one.
        assertTrue(task.unconfined)
        task.pickSandbox(SandboxProfile.standard)
        assertEquals(AgentProvider.claude to false, task.run.provider to task.unconfined)
        task.pickSandbox(null)
        assertEquals(AgentProvider.codex, task.run.provider)
        task.pickProvider(AgentProvider.claude)
        assertEquals(AgentProvider.claude to false, task.run.provider to task.providerSuggested)
        assertTrue(task.holdLikely)
    }

    @Test
    fun `a model picked from the suggested CLI stays with it`() = runTest {
        server.onDiagnostics = { diagnosticsOf() }
        server.global = globalSettings(hold = true)
        server.usage = usageLimits(90.0, null)
        for (model in listOf("gpt-5.5", "default")) {
            val task = task()
            assertTrue(task.providerSuggested)
            task.pickModel(model)
            assertEquals(AgentProvider.codex to model, task.run.provider to task.run.model)
            task.write("do it")
            start(task)
            assertEquals(AgentProvider.codex, server.creates.last().request.agentProvider)
        }
    }

    @Test
    fun `a suggestion gives way to a model, to the repo's CLI and to what isn't known`() = runTest {
        server.onDiagnostics = { diagnosticsOf() }
        server.global = globalSettings(hold = true)
        server.usage = usageLimits(90.0, null)
        val model = task(TaskDraft(repo = "/repos/a", model = "sonnet"))
        assertEquals(AgentProvider.claude to "sonnet", model.run.provider to model.run.model)
        server.config = { repoConfig("claude") }
        val pinned = task()
        assertEquals(AgentProvider.claude to false, pinned.run.provider to pinned.providerSuggested)
        assertTrue(pinned.providerPinned)
        server.config = { repoConfig() }
        server.onDiagnostics = { throw ServerProblemException(ServerProblem.Unreachable) }
        val unread = task()
        assertEquals(AgentProvider.claude to false, unread.run.provider to unread.providerSuggested)
    }

    @Test
    fun `commands are read once for each CLI and repo`() = runTest {
        val reads = mutableListOf<Pair<String, AgentProvider>>()
        var fails = true
        server.onCommands = { repo, provider ->
            reads += repo to provider
            if (fails) throw ServerProblemException(ServerProblem.Unreachable)
            listOf(command(repo.last() + provider.value))
        }
        val task = task()
        fun load(provider: AgentProvider): List<String>? {
            task.loadCommands(provider)
            runCurrent()
            return task.commands(provider).value?.map { it.name }
        }
        assertNull(load(AgentProvider.claude))
        assertEquals(ServerProblem.Unreachable, task.commands(AgentProvider.claude).problem)
        fails = false
        repeat(2) { assertEquals(listOf("aclaude"), load(AgentProvider.claude)) }
        assertEquals(listOf("acodex"), load(AgentProvider.codex))
        assertEquals(3, reads.size)
        task.pickRepo("/repos/b")
        assertTrue(task.commands(AgentProvider.claude).loading)
        assertEquals(listOf("bclaude"), load(AgentProvider.claude))
    }

    @Test
    fun `commands of the repo before don't come late`() = runTest {
        val slow = CompletableDeferred<Unit>()
        server.onCommands = { repo, _ -> if (repo == "/repos/a") slow.await().let { listOf(command("old")) } else listOf(command("new")) }
        val task = task()
        task.loadCommands(AgentProvider.claude)
        runCurrent()
        task.pickRepo("/repos/b")
        task.loadCommands(AgentProvider.claude)
        slow.complete(Unit)
        runCurrent()
        assertEquals(listOf("new"), task.commands(AgentProvider.claude).value?.map { it.name })
    }

    @Test
    fun `a command brings its CLI, and keeps it while it is in the prompt`() = runTest {
        val task = task()
        task.pickProvider(AgentProvider.codex)
        task.pickModel("gpt-5.5")
        task.insert(Commands.Insertion("/ship it", 6, AgentProvider.claude, CommandPin("/ship", AgentProvider.claude)))
        assertEquals("/ship it" to RunSelection(AgentProvider.claude, "opus", "high"), task.draft.prompt to task.run)
        assertFalse(task.allows(AgentProvider.codex))
        task.pickProvider(AgentProvider.codex)
        assertEquals(AgentProvider.claude, task.run.provider)
        // One that both know doesn't free it.
        task.insert(Commands.Insertion("/review /ship it", 8, AgentProvider.claude, null))
        assertFalse(task.allows(AgentProvider.codex))
        // Another command that only starts the same.
        task.write("/ship-it now")
        assertTrue(task.allows(AgentProvider.codex))
        task.write("do it")
        assertTrue(task.allows(AgentProvider.codex))
        task.pickProvider(AgentProvider.codex)
        assertEquals(AgentProvider.codex, task.run.provider)
    }

    @Test
    fun `a command that comes back brings its CLI back`() = runTest {
        val task = task()
        task.insert(Commands.Insertion("/ship it", 6, AgentProvider.claude, CommandPin("/ship", AgentProvider.claude)))
        task.write("do it")
        task.pickProvider(AgentProvider.codex)
        task.pickModel("gpt-5.5")
        task.write("/ship it")
        assertEquals(AgentProvider.claude to "opus", task.run.provider to task.run.model)
        assertFalse(task.unconfined)
        // Without it the operator's pick counts again.
        task.write("do it")
        assertEquals(AgentProvider.codex to "gpt-5.5", task.run.provider to task.run.model)
        task.write("/ship it")
        start(task)
        assertEquals(AgentProvider.claude, server.creates.single().request.agentProvider)
    }

    @Test
    fun `a cancelled start keeps the draft, and the next one is a new one`() = runTest {
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        val task = task()
        task.cancel()
        task.write("do it")
        task.attach(listOf(Picked("photo.jpg")))
        runCurrent()
        start(task)
        repeat(2) { task.cancel() }
        runCurrent()
        assertEquals(listOf(server.creates.single().spawnId), server.cancels)
        // The answer to the cancel settles nothing.
        assertEquals(true, task.starting?.canceling)
        answer.complete(StartResult.Failed(StartProblem.Canceled))
        runCurrent()
        assertEquals(null to StartProblem.Canceled, task.starting to task.problem())
        assertEquals("do it" to 1, task.draft.prompt to task.attachments.rows.size)
        server.answer = { StartResult.Started(session("new")) }
        start(task)
        assertEquals(2, server.creates.map { it.key }.toSet().size)
        assertEquals(Outcome.Started("new"), task.outcome)
    }

    @Test
    fun `a start that can't be cancelled any more goes on`() = runTest {
        val answer = CompletableDeferred<StartResult>()
        server.answer = { answer.await() }
        server.onCancel = { false }
        val task = task()
        task.write("do it")
        start(task)
        task.cancel()
        runCurrent()
        assertEquals(false to null, task.starting?.canceling to task.starting?.cancelProblem)
        server.onCancel = { throw ServerProblemException(ServerProblem.Unreachable) }
        task.cancel()
        runCurrent()
        assertEquals(false to ServerProblem.Unreachable, task.starting?.canceling to task.starting?.cancelProblem)
        answer.complete(StartResult.Started(session("new")))
        runCurrent()
        assertEquals(Outcome.Started("new"), task.outcome)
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
        assertEquals(listOf(issue), task.issues.value?.issues)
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
        task.showVersion(0)
        assertEquals("Rough prompt\n", task.draft.prompt)
        task.showVersion(1)
        assertEquals("Brief, edited", disk.prompt)
        start(task)
        assertNull(disk.versions)
    }

    @Test
    fun `no round loses what the operator wrote`() = runTest {
        shapes.onShape = { shapeRound(questions = "") }
        var task = task()
        fun accept(brief: String) {
            shapes.onBrief = { brief }
            task.shape()
            runCurrent()
            task.useBrief()
            runCurrent()
            assertEquals(brief, disk.prompt)
        }
        task.write("Rough prompt")
        accept("First brief")
        task.showVersion(0)
        task.showVersion(1)
        accept("Second brief")
        assertEquals(listOf("Rough prompt", "Second brief"), disk.versions?.texts, "an untouched brief isn't the operator's")
        task.write("Second brief, edited")
        accept("Third brief")
        task.write("Something else entirely")
        task = task(disk)
        accept("Fourth brief")
        task.write("Fourth brief, edited")
        // Another round from the original leaves the edited brief alone.
        task.showVersion(0)
        accept("Fifth brief")
        val own = listOf("Rough prompt", "Second brief, edited", "Something else entirely", "Fourth brief, edited")
        assertEquals(own + "Fifth brief", disk.versions?.texts)
        own.forEachIndexed { version, text ->
            task.showVersion(version)
            assertEquals(text, disk.prompt)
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

    // Another server.

    private val elsewhere by lazy { Server("elsewhere").apply { repos = { listOf(repo("c", 1), repo("d", 2)) } } }

    private fun TestScope.move(from: NewTask, to: NewTask, machine: SessionHost? = null, keepIssue: Boolean = false, moves: Boolean = true) {
        assertEquals(moves, from.handTo(to, "/repos/c", machine, keepIssue))
        from.leave()
        to.enter()
        pass(200)
    }

    @Test
    fun `a draft moves to another server with everything in it`() = runTest {
        val written =
            TaskDraft(
                "do it", "/repos/b", baseBranch = "dev", model = "sonnet", effort = "low", planGate = true, autopilot = false,
                sandboxProfile = SandboxProfile.standard, executionEffort = "high", command = CommandPin("/ship", AgentProvider.claude),
                mode = TaskMode.Code, requirements = listOf(Capability.xcode), versions = PromptVersions(listOf("do", "do it"), 1, "do it"),
            )
        val task = task(written)
        task.attach(listOf(Picked("photo.jpg")))
        runCurrent()
        val other = task(server = elsewhere)
        other.leave()
        move(task, other)
        val kept = other.draft.copy(attachments = emptyList())
        assertEquals(written.copy(repo = "/repos/c", repoPicked = true, baseBranch = null), kept)
        assertEquals(other.draft, elsewhere.disk)
        assertEquals("main", other.baseBranch)
        assertFalse(other.restored, "it is the one being written")
        assertEquals(listOf("photo.jpg" to "/s/1"), other.draft.attachments.map { it.name to it.path })
        assertEquals(1, elsewhere.uploads)
        assertEquals(TaskDraft(repo = "/repos/b"), disk)
        assertEquals(emptyList(), task.attachments.rows)
        assertEquals(false to true, task.holds to other.holds)
        start(other)
        assertEquals("/repos/c" to emptyList<Create>(), elsewhere.creates.single().request.repoPath to server.creates.toList())
    }

    @Test
    fun `an issue moves only with its repository`() = runTest {
        val linked = LinkedIssue(issue, "Work on #7")
        fun moved(keepIssue: Boolean): TaskDraft {
            val task = task(TaskDraft("Work on #7", "/repos/b", issue = linked))
            val other = task(server = elsewhere)
            move(task, other, keepIssue = keepIssue)
            return other.draft
        }
        assertEquals("Work on #7" to linked, moved(keepIssue = true).run { prompt to issue })
        assertEquals("" to null, moved(keepIssue = false).run { prompt to issue })
    }

    @Test
    fun `an unanswered start warns on the other server that the next one can be a second`() = runTest {
        server.answer = failed(StartProblem.MayHaveStarted)
        val task = task()
        task.write("do it")
        start(task)
        val other = task(server = elsewhere)
        move(task, other)
        assertEquals(StartProblem.Interrupted, other.problem(), "the promise not to run twice was this server's")
        assertNull(other.draft.attempt)
        assertNull(task.outcome)
        start(other)
        assertNotEquals(server.creates.single().key, elsewhere.creates.single().key)
    }

    @Test
    fun `files left out are named where the draft is`() = runTest {
        val task = task()
        task.attach(List(Attachments.MAX_FILES + 2) { Picked("$it") })
        pass(100)
        val other = task(server = elsewhere)
        move(task, other)
        assertEquals(0 to 2, task.leftOut to other.leftOut)
        other.discard()
        assertEquals(0, other.leftOut)
    }

    @Test
    fun `a failed start whose text was erased holds nothing and leaves no warning`() = runTest {
        for (problem in listOf(StartProblem.MayHaveStarted, StartProblem.NotReached(ServerProblem.Unreachable), StartProblem.SignInExpired)) {
            server.answer = failed(problem)
            val task = task()
            task.write("do it")
            start(task)
            assertTrue(task.holds, "the draft is still there")
            task.write("")
            assertEquals(problem, task.problem())
            assertFalse(task.holds)
            val other = task(server = elsewhere)
            move(task, other)
            assertNull(other.outcome)
            assertFalse(other.holds)
        }
    }

    @Test
    fun `a start that ended while nobody looked holds its message`() = runTest {
        server.answer = { StartResult.Started(session("new").copy(host = SessionHost("m2", "Studio", InstancePlatform.linux))) }
        val task = task()
        task.write("do it")
        task.leave()
        start(task)
        assertFalse(task.draft.hasContent)
        assertTrue(task.holds)
        task.close()
        assertFalse(task.holds)
    }

    @Test
    fun `a refusal stays with the server that refused`() = runTest {
        server.answer = failed(StartProblem.Refused("no"))
        val task = task()
        task.write("do it")
        start(task)
        val other = task(server = elsewhere)
        move(task, other)
        assertNull(other.outcome)
        assertEquals("do it", other.draft.prompt)
    }

    @Test
    fun `nothing moves while a start is under way or a file is being copied`() = runTest {
        val task = task()
        val other = task(TaskDraft("theirs", "/repos/d"), elsewhere)
        task.write("mine")
        task.attach(listOf(Picked("photo.jpg")))
        move(task, other, moves = false)
        assertEquals("mine" to "theirs", task.draft.prompt to other.draft.prompt)
        elsewhere.answer = { CompletableDeferred<StartResult>().await() }
        start(other)
        move(task, other, moves = false)
        assertEquals("mine" to "theirs", task.draft.prompt to other.draft.prompt)
        server.answer = { CompletableDeferred<StartResult>().await() }
        start(task)
        move(task, task(server = Server("third")), moves = false)
        assertEquals("mine", task.draft.prompt)
    }

    @Test
    fun `the repositories of a server that isn't on the screen can be read`() = runTest {
        val task = task(server = elsewhere)
        task.leave()
        elsewhere.repos = { throw ServerProblemException(ServerProblem.Unreachable) }
        task.loadRepos()
        runCurrent()
        assertEquals(ServerProblem.Unreachable, task.repos.problem)
        elsewhere.repos = { listOf(repo("c")) }
        task.loadRepos()
        runCurrent()
        assertEquals(listOf("c") to null, task.repos.run { value?.map { it.name } to problem })
    }
}
