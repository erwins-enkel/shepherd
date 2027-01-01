package run.shepherd.android.task

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BranchListing
import run.shepherd.android.api.models.BranchStatus
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.DiagnosticsSnapshot
import run.shepherd.android.api.models.EpicListing
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueListing
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.Settings
import run.shepherd.android.api.models.SlashCommand
import run.shepherd.android.api.models.SpawnPhase
import run.shepherd.android.api.models.SpawnProgressEvent
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.ShapeServer
import run.shepherd.android.server.StartProblem
import run.shepherd.android.server.StartResult
import run.shepherd.android.server.TaskServer
import run.shepherd.android.server.asSpeed
import run.shepherd.android.speed.CodexSpeedControl
import run.shepherd.android.speed.SpeedServer

/** Something read from the server. Neither a value nor a problem: still being read. */
data class Read<T>(val value: T? = null, val problem: ServerProblem? = null) {
    val loading: Boolean
        get() = value == null && problem == null
}

/** The start that is under way. [phase] is null until the server reports one. */
data class Starting(
    val spawnId: String,
    val since: Long,
    val phase: SpawnPhase? = null,
    /** The machine it goes to, if that isn't the server itself. */
    val machine: String? = null,
    /** That one has to clone the project first. */
    val clones: Boolean = false,
    /** The operator asked to give it up. */
    val canceling: Boolean = false,
    /** Why the server couldn't be asked to. */
    val cancelProblem: ServerProblem? = null,
) {
    /** Another machine can't be asked. */
    val cancelable: Boolean
        get() = machine == null && !canceling
}

/** How the last start ended. */
sealed interface Outcome {
    data class Started(val session: String) : Outcome

    /** It runs on [machine]. This server lists it only once that one reported it. */
    data class Elsewhere(val machine: String) : Outcome

    data class Held(val task: HeldTask) : Outcome

    /** The draft is still there. [machine] is where the task was sent, if that wasn't the server itself. */
    data class Failed(val problem: StartProblem, val machine: String? = null) : Outcome
}

/**
 * The task being written on one server (`ComposeModel.swift`, `ComposeSubmission.swift`). It outlives the
 * screen, so uploads and a start go on without it. Everything is snapshot state of the main thread.
 */
class NewTask(
    private val server: TaskServer,
    machines: MachineServer,
    shapes: ShapeServer,
    speeds: SpeedServer,
    saved: TaskDraft,
    private val save: (TaskDraft) -> Unit,
    /** Returns once the draft is on the disk. */
    private val saveDurably: suspend (TaskDraft) -> Unit,
    files: File,
    /** The sessions known now. */
    private val sessions: () -> List<Session>,
    /** Adds a session to the list. */
    private val list: suspend (Session) -> Unit,
    spawns: Flow<SpawnProgressEvent>,
    private val scope: CoroutineScope,
    io: CoroutineDispatcher,
    private val now: () -> Long,
    private val newId: () -> String,
    /** Which Shepherd the server is; null while that isn't known. */
    instance: () -> String? = { null },
) {
    var draft by mutableStateOf(saved)
        private set

    val runOn = RunOn(machines, scope, instance)

    val shaping = Shaping(shapes, scope, now)

    /** The speed new Codex tasks get on this server. */
    val defaultSpeed = CodexSpeedControl(null, CodexSpeed.codex, speeds)

    private val coach = PromptCoach(shapes::prescribes, scope)

    val attachments = Attachments(saved.attachments, files, server::upload, ::keepFiles, scope, io, now, newId)

    var repos by mutableStateOf(Read<List<Repo>>())
        private set

    var settings by mutableStateOf(Read<Settings>())
        private set

    var config by mutableStateOf(Read<RepoConfig>())
        private set

    var branches by mutableStateOf(Read<BranchListing>())
        private set

    /** The open issues of the repo. */
    var issues by mutableStateOf(Read<IssueListing>())
        private set

    private var epics by mutableStateOf<EpicListing?>(null)

    /** GitHub didn't deliver them, so an empty list says nothing. */
    val issuesFailed: Boolean
        get() = issues.value?.error != null

    /** Read when they are first looked at. */
    private var commands by mutableStateOf(mapOf<AgentProvider, Read<List<SlashCommand>>>())

    private var limits by mutableStateOf<UsageLimits?>(null)
    private var diagnostics by mutableStateOf<DiagnosticsSnapshot?>(null)
    private var baseStatus by mutableStateOf<BranchStatus?>(null)

    var repairing by mutableStateOf(false)
        private set

    var repairProblem by mutableStateOf<StartProblem?>(null)
        private set

    var starting by mutableStateOf<Starting?>(null)
        private set

    /** An attempt that was never answered, for instance because the app ended meanwhile. */
    var outcome by mutableStateOf<Outcome?>(saved.attempt?.let { Outcome.Failed(StartProblem.MayHaveStarted, it.machine) })
        private set

    /** The draft is from before the screen was opened. */
    var restored by mutableStateOf(false)
        private set

    /** Files the last pick had too many. */
    var leftOut by mutableStateOf(0)
        private set

    private var showing = false
    /** The draft just came from another server, so it isn't an old one. */
    private var arrived = false
    private var reposLoading: Job? = null
    private var loading: Job? = null
    private var repoLoading: Job? = null
    private var issuesLoading: Job? = null
    private val commandsLoading = mutableMapOf<AgentProvider, Job>()

    init {
        scope.launch {
            spawns.collect { event ->
                starting?.let { if (it.spawnId == event.spawnId) starting = it.copy(phase = event.phase) }
            }
        }
    }

    // What the screen shows and the request says.

    /** With the CLI that isn't held back in place of the global one. Another machine has limits of its own. */
    private val global: Settings?
        get() = settings.value?.let {
            val claudeHeld = runOn.elsewhere == null && Readiness.holdLikely(it, limits, AgentProvider.claude)
            it.copy(defaultAgentProvider = RunConfig.suggestedProvider(it.defaultAgentProvider, diagnostics, claudeHeld))
        }

    private val defaults: RunDefaults?
        get() = (if (draft.followsProvider) global else settings.value)?.let { global ->
            config.value?.let { RunConfig.defaults(global, it) }
        }

    val run: RunSelection
        get() {
            // The command may have come back after another CLI was picked.
            val picks = RunPicks(draft.commandProvider ?: draft.provider, draft.model, draft.effort, draft.executionEffort)
            return RunConfig.resolve(defaults, picks).let { if (planned) it else it.copy(executionEffort = "default") }
        }

    /** The repo names the CLI, and the operator didn't. */
    val providerPinned: Boolean
        get() = draft.provider == null && RunConfig.pinnedProvider(config.value?.agentProvider) != null

    /** Codex stands in for Claude, which the server would hold back. */
    val providerSuggested: Boolean
        get() =
            draft.followsProvider && !providerPinned && config.value != null && global?.defaultAgentProvider != settings.value?.defaultAgentProvider

    /** The task stops for its plan, so it can go on with another effort. */
    val planned: Boolean
        get() = mode.guarded && planGate == true

    /** What the task runs in unless the operator picks something else. Null while that is unknown. */
    val inheritedSandbox: SandboxProfile?
        get() = Sandbox.inherited(config.value, mode)

    val sandbox: SandboxProfile?
        get() = Sandbox.picked(draft.sandboxProfile, mode)

    /** The server runs Codex without a sandbox, whatever the repo or the operator says. */
    val unconfined: Boolean
        get() = run.provider == AgentProvider.codex

    val mythosAvailable: Boolean
        get() = settings.value?.mythosAvailable == true

    val mode: TaskMode
        get() = draft.taskMode

    /** Something here waits for the operator. A failure does only with its draft, which may be erased by now. */
    val holds: Boolean
        get() = draft.hasContent || starting != null || (outcome != null && outcome !is Outcome.Failed)

    /** What a round of shaping would be about now. Null while the engine isn't known. */
    private val shapeSubject: ShapeSubject?
        get() = run.provider?.let { ShapeSubject(draft.repo.orEmpty(), draft.prompt, it, run.model, mode) }

    val canShape: Boolean
        get() = starting == null && shapeBlocker == null && shapeSubject != null

    val shapeBlocker: ShapeBlocker?
        get() = ShapeBlocker.of(shaping.running || shaping.composing, mode, draft.repo, draft.prompt)

    /** The prompt names a fix before the problem, which shaping could turn around. */
    val coached: Boolean
        get() = coach.visible

    /** Null while the repo's own setting is unknown. */
    val planGate: Boolean?
        get() = draft.planGate ?: config.value?.planGateEnabled

    val autopilot: Boolean?
        get() = draft.autopilot ?: config.value?.autopilotEnabled

    /** Null while the repo's branches are being read. */
    val baseBranch: String?
        get() = draft.baseBranch ?: if (branches.loading) null else Repositories.baseBranch(branches.value)

    val baseMissing: Boolean
        get() = Repositories.baseMissing(branches.value, baseStatus)

    val holdLikely: Boolean
        // Another machine has limits of its own.
        get() = runOn.elsewhere == null && Readiness.holdLikely(settings.value, limits, run.provider)

    /** Why the task can't start now; null when it can. */
    val blocker: Blocker?
        get() = Readiness.blocker {
            when (it) {
                Blocker.Starting -> starting != null
                // The request of an unanswered attempt is complete.
                else -> draft.attempt == null && applies(it)
            }
        }

    private fun applies(blocker: Blocker): Boolean =
        when (blocker) {
            Blocker.Starting -> starting != null
            Blocker.Uploading -> attachments.rows.any { it.pending }
            Blocker.UploadFailed -> attachments.rows.any { it.state is UploadState.Failed }
            Blocker.Repairing -> repairing
            Blocker.NoRepo -> draft.repo == null
            Blocker.Loading -> settings.loading || config.loading || baseBranch == null
            Blocker.BaseMissing -> baseMissing
            Blocker.EmptyPrompt -> draft.prompt.isBlank() && draft.issue == null
            Blocker.RequirementsUnclear -> runOn.unclear
            Blocker.RequirementsPending -> runOn.pending
        }

    // The screen comes and goes.

    fun enter() {
        showing = true
        restored = draft.hasContent && starting == null && !arrived
        arrived = false
        // Its session was already in the list when the operator came back.
        if (outcome is Outcome.Started) outcome = null
        follow()
        load()
    }

    /** Also when the screen is only rebuilt, for instance on rotation. What it tells the operator stays. */
    fun leave() {
        showing = false
        runOn.pause()
        follow()
    }

    /** The operator closed the screen and has seen what it said. A failure stays with its draft. */
    fun close() {
        leftOut = 0
        if (outcome !is Outcome.Failed) outcome = null
    }

    /** For a screen that only needs to know which models there are. */
    fun loadSettings() {
        if (settings.value == null && !settings.loading) scope.launch { settings = read { readSettings() } }
    }

    /** For a screen that offers the repositories of other servers too. */
    fun loadRepos() {
        reposLoading?.cancel()
        repos = Read(repos.value)
        reposLoading = scope.launch { repos = read(repos.value) { server.repos() } }
    }

    /** Reads everything the screen offers, again too after a failure. */
    fun load() {
        loading?.cancel()
        reposLoading?.cancel()
        if (showing) runOn.resume()
        // What is there stays until the answer comes; a problem doesn't.
        settings = Read(settings.value)
        repos = Read(repos.value)
        loading =
            scope.launch {
                launch {
                    settings = read(settings.value) { readSettings() }
                    follow()
                }
                // Only decides whether to offer the choice to wait; without it the server still holds.
                launch { limits = read { server.limits() }.value }
                // Likewise for suggesting another CLI.
                launch { diagnostics = read { server.diagnostics() }.value }
                repos = read(repos.value) { server.repos() }
                chooseFirstRepo()
            }
    }

    private suspend fun readSettings(): Settings {
        val saves = defaultSpeed.saves
        val now = server.settings()
        if (saves == defaultSpeed.saves) now.defaultCodexSpeed?.let { defaultSpeed.sync(it.asSpeed()) }
        return now
    }

    /** Null while it isn't known that Codex starts the task on this server, and for a server without such a default. */
    val defaultSpeedShown: CodexSpeedControl?
        get() =
            defaultSpeed.takeIf {
                run.provider == AgentProvider.codex && runOn.elsewhere == null && settings.value?.defaultCodexSpeed != null
            }

    /** Goes on when the sheet is closed. */
    fun pickDefaultSpeed(speed: CodexSpeed) {
        scope.launch { defaultSpeed.select(speed) }
    }

    /** A failed read keeps what was known [before]. */
    private suspend fun <T> read(before: T? = null, request: suspend () -> T): Read<T> =
        try {
            Read(request())
        } catch (e: ServerProblemException) {
            Read(before, e.problem)
        }

    private fun chooseFirstRepo() {
        val all = repos.value
        val current = draft.repo
        if (all == null || starting != null || draft.attempt != null) {
            current?.let(::loadRepo)
            return
        }
        // An untouched draft starts out in the repo used last; a repo that is gone can't be kept.
        val keep = current != null && all.any { it.path == current } && draft != TaskDraft(repo = current)
        val repo = if (keep) current else Repositories.preselected(all, sessions())?.path
        if (repo != current) moveTo(repo, picked = false) else repo?.let(::loadRepo)
    }

    private fun moveTo(repo: String?, picked: Boolean) {
        change { unlinked().copy(repo = repo, repoPicked = picked, baseBranch = null) }
        issuesLoading?.cancel()
        issues = Read()
        epics = null
        commandsLoading.values.forEach { it.cancel() }
        commands = emptyMap()
        config = Read()
        branches = Read()
        repairing = false
        repairProblem = null
        repo?.let(::loadRepo)
    }

    private fun loadRepo(repo: String) {
        repoLoading?.cancel()
        config = Read(config.value)
        branches = Read(branches.value)
        baseStatus = null
        repoLoading =
            scope.launch {
                launch {
                    config = read(config.value) { server.repoConfig(repo) }
                    follow()
                }
                branches = read(branches.value) { server.branches(repo) }
                // Only a repo without any branch can lack a commit to start from.
                if (branches.value?.branches?.isEmpty() == true)
                    baseStatus = baseBranch?.let { base -> read { server.branchStatus(repo, base) }.value }
            }
    }

    fun loadIssues() {
        val repo = draft.repo ?: return
        issuesLoading?.cancel()
        issues = Read(issues.value?.takeIf { it.error == null })
        issuesLoading =
            scope.launch {
                // Without them no issue is known to belong to an epic, and all are shown.
                val epics = async { read { server.epics(repo) }.value }
                val listing = read { server.issues(repo) }
                // Together, so that no issue shows up only to disappear.
                this@NewTask.epics = epics.await()
                issues = listing
            }
    }

    /** What the filter needs to know about the repo. */
    fun aboutIssues(filter: IssueFilterSettings?): IssueFilter.About {
        val repo = repos.value?.firstOrNull { it.path == draft.repo }
        return IssueFilter.About(
            viewer = issues.value?.viewer,
            fork = repo?.isFork == true,
            exception = if (repo == null || filter == null) null else IssueFilterRules.override(filter, repo),
            epics = epics?.epics.orEmpty().map { it.parentIssueNumber }.toSet(),
            subIssues = epics?.subIssues.orEmpty().toSet(),
        )
    }

    fun commands(provider: AgentProvider): Read<List<SlashCommand>> = commands[provider] ?: Read()

    /** Reads them once for each repo, again only after a failure. */
    fun loadCommands(provider: AgentProvider) {
        val repo = draft.repo ?: return
        if (commands[provider]?.problem == null && commands[provider] != null) return
        commands = commands + (provider to Read())
        commandsLoading[provider] = scope.launch {
            val read = read { server.commands(repo, provider) }
            commands = commands + (provider to read)
        }
    }

    /** Makes the first commit of an empty repo, so a task has something to start from. */
    fun repair() {
        val repo = draft.repo ?: return
        val branch = baseBranch ?: return
        if (repairing || starting != null) return
        repairing = true
        repairProblem = null
        scope.launch {
            val problem =
                try {
                    server.createFirstCommit(repo, branch)
                    null
                } catch (e: RefusedException) {
                    StartProblem.Refused(e.reason)
                } catch (e: ServerProblemException) {
                    StartProblem.NotReached(e.problem)
                }
            if (draft.repo != repo) return@launch
            repairing = false
            repairProblem = problem
            if (problem == null) {
                branches = Read()
                loadRepo(repo)
            }
        }
    }

    // The operator's edits.

    fun write(prompt: String) = change { copy(prompt = prompt) }

    fun pickMode(mode: TaskMode) = change { copy(mode = mode) }

    /** Null is Automatic. */
    fun pickMachine(machine: SessionHost?) = change { copy(target = machine) }

    /** From now on they are the operator's, and nothing is read from the task any more. */
    fun require(requirements: List<Capability>) = change { copy(requirements = requirements) }

    fun shape() {
        if (!canShape) return
        shapeSubject?.let(shaping::start)
        follow()
    }

    /** Puts the brief in place of the prompt. Nothing the operator wrote is lost. */
    fun useBrief() = shaping.useBrief { brief ->
        change { copy(prompt = brief, versions = PromptVersions.accepting(brief, versions, prompt)) }
    }

    fun discardShaping() {
        shaping.discard()
        follow()
    }

    /** Puts another of the draft's versions in place of the prompt. Edits stay with the one they were made to. */
    fun showVersion(index: Int) = change {
        versions?.updated(prompt)?.let { copy(prompt = it[index], versions = versions.copy(texts = it, shown = index)) } ?: this
    }

    fun pickRepo(path: String) {
        if (starting != null) return
        if (path != draft.repo) {
            moveTo(path, picked = true)
        } else {
            draft = draft.copy(repoPicked = true)
            save(draft)
        }
    }

    fun pickBaseBranch(name: String) = change { copy(baseBranch = name) }

    /** [prompt] describes the issue; it fills the prompt unless something is written there. */
    fun link(issue: Issue, prompt: String) = change {
        val unwritten = this.prompt.isBlank() || this.prompt == this.issue?.prompt
        copy(issue = LinkedIssue(issue, prompt), prompt = if (unwritten) prompt else this.prompt)
    }

    /**
     * Another screen prepares a task. It replaces the draft, so what is written is the operator's to give up
     * first. A start that is under way stays what it is.
     */
    fun propose(proposal: TaskDraft) {
        if (starting != null) return
        discard()
        moveTo(proposal.repo, picked = true)
        change { proposal.copy(repoPicked = true) }
    }

    /**
     * Moves the draft to [other], the new task of another server, which has the repository at [repo]. It replaces
     * the draft there. False, and nothing moved, while a start is under way on either side or a picked file is
     * being copied.
     */
    fun handTo(other: NewTask, repo: String, machine: SessionHost?, keepIssue: Boolean): Boolean {
        if (starting != null || other.starting != null || attachments.copying) return false
        val moving = (if (keepIssue) draft else draft.unlinked()).copy(attempt = null)
        // It may have started a task. Its key is no good on another server, so the next start can be a second one.
        val unsure = (outcome as? Outcome.Failed)?.problem.let { it == StartProblem.MayHaveStarted || it == StartProblem.Interrupted }
        other.propose(moving.copy(repo = repo, baseBranch = null, target = machine, attachments = emptyList()))
        if (unsure && moving.hasContent) other.outcome = Outcome.Failed(StartProblem.Interrupted)
        other.arrived = true
        other.leftOut = leftOut
        attachments.handTo(other.attachments)
        discard()
        return true
    }

    fun unlink() = change { unlinked() }

    /** Another CLI has other models, so its default comes with it. */
    fun pickProvider(provider: AgentProvider) = change { if (allows(provider)) with(provider) else this }

    private fun TaskDraft.with(provider: AgentProvider) =
        if (provider == run.provider) copy(provider = provider) else copy(provider = provider, model = null)

    /** Whether it knows the command in the prompt. */
    fun allows(provider: AgentProvider): Boolean = draft.commandProvider.let { it == null || it == provider }

    /** Puts a command into the prompt and goes on with the CLI it is for. One that is there already still holds its CLI. */
    fun insert(command: Commands.Insertion) = change {
        val pin = command.pin ?: this.command?.takeIf { it.provider == command.provider }
        with(command.provider).copy(prompt = command.prompt, command = pin)
    }

    /** It belongs to the CLI on the screen, which may only be a suggestion so far. */
    fun pickModel(model: String) = change { copy(provider = provider ?: run.provider, model = model) }

    fun pickEffort(effort: String) = change { copy(effort = effort) }

    fun pickExecutionEffort(effort: String) = change { copy(executionEffort = effort) }

    /** Null follows the repo. */
    fun pickSandbox(profile: SandboxProfile?) = change { copy(sandboxProfile = profile) }

    fun pickPlanGate(on: Boolean) = change { copy(planGate = on) }

    fun pickAutopilot(on: Boolean) = change { copy(autopilot = on) }

    fun attach(files: List<PickedFile>) {
        if (starting != null || files.isEmpty()) return
        change { this }
        leftOut = attachments.add(files)
    }

    fun detach(id: String) {
        if (starting != null) return
        change { this }
        leftOut = 0
        attachments.remove(id)
    }

    /** Throws the draft away. */
    fun discard() {
        if (starting != null) return
        outcome = null
        clear()
    }

    private fun clear() {
        attachments.clear()
        leftOut = 0
        restored = false
        draft = TaskDraft(repo = draft.repo)
        save(draft)
        follow()
    }

    /** Lets go of what was about an earlier draft, and asks about this one. */
    private fun follow() {
        if (shaping.visible && shaping.subject != shapeSubject) shaping.discard()
        runOn.update(draft)
        coach.update(draft.prompt, showing && starting == null && shapeBlocker == null && !shaping.visible)
    }

    /** An edited draft is another task, so an earlier attempt or refusal no longer speaks for it. */
    private fun change(edit: TaskDraft.() -> TaskDraft) {
        if (starting != null) return
        draft = draft.edit().copy(attempt = null)
        if ((outcome as? Outcome.Failed)?.problem.let { it is StartProblem.Refused || it == StartProblem.Canceled }) outcome = null
        save(draft)
        follow()
    }

    /** Also while a start is under way: this isn't the operator's edit. */
    private fun keepFiles(files: List<Attachment>) {
        draft = draft.copy(attachments = files)
        save(draft)
        follow()
    }

    // The start.

    /** [force]: start although the server would hold the task back. */
    fun start(force: Boolean = false) {
        if (blocker != null) return
        val attempt = draft.attempt ?: newAttempt(force) ?: return
        val clones = attempt.machine != null && runOn.elsewhere?.let(runOn::needsClone) == true
        starting = Starting(attempt.spawnId, now(), machine = attempt.machine, clones = clones)
        outcome = null
        shaping.discard()
        draft = draft.copy(attempt = attempt)
        scope.launch {
            // On the disk first: if the app ends now, the task may run and must not start twice.
            saveDurably(draft)
            val result = server.create(attempt.request, attempt.spawnId, attempt.key)
            if (result is StartResult.Started && result.session.host == null) list(result.session)
            starting = null
            settle(result, attempt.machine)
            // What was known about the machines may be why it failed.
            if (showing && result is StartResult.Failed) runOn.resume()
            follow()
        }
    }

    /** Asks the server to give the start up. Whether it did is for the answer to the start to say. */
    fun cancel() {
        val current = starting?.takeIf { it.cancelable } ?: return
        starting = current.copy(canceling = true, cancelProblem = null)
        scope.launch {
            val asked = read { server.cancel(current.spawnId) }
            // It wasn't given up, so it can be asked again.
            if (asked.value != true)
                starting?.let { if (it.spawnId == current.spawnId) starting = it.copy(canceling = false, cancelProblem = asked.problem) }
        }
    }

    /** Null when old uploads have to be repeated first; [blocker] then says so. */
    private fun newAttempt(force: Boolean): Attempt? {
        if (attachments.renewStale()) return null
        val repo = draft.repo ?: return null
        val base = baseBranch ?: return null
        val request = draft.request(repo, base, run, force, runOn.picked?.instanceId, runOn.requirements)
        return Attempt(newId(), newId(), request, runOn.elsewhere?.name)
    }

    private fun settle(result: StartResult, machine: String?) {
        when (result) {
            is StartResult.Started -> {
                val host = result.session.host
                outcome =
                    when {
                        host != null -> Outcome.Elsewhere(host.name)
                        showing -> Outcome.Started(result.session.id)
                        else -> null
                    }
                clear()
            }
            is StartResult.Held -> {
                outcome = Outcome.Held(result.task)
                clear()
            }
            is StartResult.Failed -> {
                // These are final for their key. Any other attempt may still be answered.
                when (result.problem) {
                    is StartProblem.Refused,
                    StartProblem.Interrupted,
                    StartProblem.Canceled -> change { this }
                    else -> Unit
                }
                // The server may have lost the files.
                if (result.problem is StartProblem.Refused && result.problem.invalid) attachments.renewAll()
                outcome = Outcome.Failed(result.problem, machine)
            }
        }
    }
}
