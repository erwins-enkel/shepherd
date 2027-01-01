package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.dictation.WritingField
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.server.StartProblem
import run.shepherd.android.task.Commands
import run.shepherd.android.task.NewTask
import run.shepherd.android.task.RepoChoice
import run.shepherd.android.task.RepoChoices
import run.shepherd.android.task.RunConfig
import run.shepherd.android.task.Sandbox
import run.shepherd.android.task.modelName

/**
 * Changes one choice of the new task. [field] is its prompt, [trigger] the symbol in it that opened the sheet, if one
 * did. [onMove]: it belongs to another server.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewTaskSheet(
    sheet: NewTaskSheet,
    task: NewTask,
    field: WritingField,
    trigger: Commands.Trigger?,
    queues: ServerQueues,
    places: TaskServers,
    onMove: (TaskMove) -> Unit,
    onDismiss: () -> Unit,
) =
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        when (sheet) {
            NewTaskSheet.Repo -> RepoSheet(task, places, onMove, onDismiss)
            NewTaskSheet.Branch -> BranchSheet(task, onDismiss)
            NewTaskSheet.Issue -> IssueSheet(task, field, trigger, queues, onDismiss)
            NewTaskSheet.Commands -> CommandSheet(task, field, trigger, onDismiss)
            NewTaskSheet.Engine -> EngineSheet(task)
            NewTaskSheet.Sandbox -> SandboxSheet(task, onDismiss)
            NewTaskSheet.RunOn -> RunOnSheet(task, places, onMove, onDismiss)
            NewTaskSheet.Requirement -> RequirementSheet(task, onDismiss)
        }
    }

/** The repositories of all connected servers. */
@Composable
private fun RepoSheet(task: NewTask, places: TaskServers, onMove: (TaskMove) -> Unit, onDismiss: () -> Unit) {
    val choices = places.choices
    val selected = places.choice
    val recent = RepoChoices.recent(choices)
    Searchable(stringResource(R.string.newtask_repo_label)) { search ->
        fun repo(choice: RepoChoice, group: String) =
            item("$group ${choice.key}") {
                Choice(choice.name, repoDetail(choice, places), choice == selected) {
                    onDismiss()
                    val move = places.moveFor(choice)
                    if (move != null) onMove(move) else choice.paths[places.current.profile.id]?.let(task::pickRepo)
                }
            }
        // Without the repositories of these the list isn't complete.
        for (server in places.all) {
            val repos = server.newTask.repos
            val problem = repos.problem
            if (problem != null)
                item("failed ${server.profile.id}") {
                    if (places.several) Heading(server.profile.name)
                    Failure(problem, Modifier.padding(horizontal = 20.dp), retry = if (server == places.current) task::load else server.newTask::loadRepos)
                }
            else if (repos.loading)
                item("loading ${server.profile.id}") {
                    Hint(listOfNotNull(server.profile.name.takeIf { places.several }, stringResource(R.string.settings_loading)).joinToString(" · "))
                }
        }
        if (search.isBlank() && recent.isNotEmpty()) {
            item("recent") { Heading(stringResource(R.string.native_compose_repo_recent)) }
            recent.forEach { repo(it, "recent") }
            item("all") { Heading(stringResource(R.string.native_compose_repo_all)) }
        }
        val found = choices.filter { it.name.contains(search.trim(), ignoreCase = true) }
        found.forEach { repo(it, "all") }
        if (found.isEmpty() && places.all.all { it.newTask.repos.value != null })
            item("none") { Hint(stringResource(R.string.backlog_filter_none_match)) }
    }
}

/** With several servers: which of them have it. The path tells checkouts on one server apart. */
private fun repoDetail(choice: RepoChoice, places: TaskServers): String {
    if (!places.several) return choice.display
    val names = places.all.filter { it.profile.id in choice.paths }.map { it.profile.name }
    return (if (names.size == 1) names + choice.display else names).joinToString(" · ")
}

@Composable
private fun BranchSheet(task: NewTask, onDismiss: () -> Unit) =
    BranchChoices(task.branches.value?.branches.orEmpty(), task.baseBranch) {
        task.pickBaseBranch(it)
        onDismiss()
    }

@Composable
fun BranchChoices(branches: List<String>, selected: String?, onPick: (String) -> Unit) =
    Searchable(stringResource(R.string.newtask_branch_label)) { search ->
        val found = branches.filter { it.contains(search.trim(), ignoreCase = true) }
        items(found, key = { it }) { branch -> Choice(branch, null, branch == selected) { onPick(branch) } }
        if (found.isEmpty())
            item("none") {
                Hint(
                    stringResource(
                        if (branches.isEmpty()) R.string.android_newtask_no_branches else R.string.commandbar_no_matches
                    )
                )
            }
    }

@Composable
private fun EngineSheet(task: NewTask) {
    val run = task.run
    val speed = task.defaultSpeedShown
    LaunchedEffect(speed, task.settings.value?.defaultCodexModel) { speed?.load() }
    val pin = task.draft.command?.takeIf { it.provider == task.draft.commandProvider }
    val reason =
        when {
            pin != null -> stringResource(R.string.android_newtask_command_cli, stringResource(providerLabel(pin.provider)), pin.token)
            task.providerSuggested -> stringResource(R.string.newtask_agent_provider_codex_suggested_for_hold)
            task.providerPinned -> stringResource(R.string.newtask_agent_provider_repo_default)
            else -> null
        }
    val notes = listOfNotNull(reason, if (task.unconfined) stringResource(R.string.newtask_agent_provider_codex_note) else null)
    LazyColumn {
        engine(
            run.provider,
            run.model ?: "default",
            run.effort ?: "default",
            task.mythosAvailable,
            task::pickProvider,
            task::pickModel,
            task::pickEffort,
            providerNotes = notes,
            execution = run.executionEffort.takeIf { task.planned },
            onExecution = task::pickExecutionEffort,
            allows = task::allows,
        )
        if (speed != null) item("speed") { DefaultSpeedSection(speed, task::pickDefaultSpeed) }
    }
}

@Composable
private fun SandboxSheet(task: NewTask, onDismiss: () -> Unit) {
    fun pick(profile: SandboxProfile?) {
        task.pickSandbox(profile)
        onDismiss()
    }
    LazyColumn {
        item("heading") { Heading(stringResource(R.string.newtask_sandbox_label)) }
        val confinable = !task.unconfined
        val current = if (confinable) task.sandbox else SandboxProfile.trusted
        item("inherited") { Choice(inheritedSandboxText(task), null, current == null, confinable) { pick(null) } }
        items(Sandbox.profiles, key = { it.value }) { profile ->
            val enabled = confinable && Sandbox.offers(profile, task.mode)
            Choice(stringResource(sandboxLabel(profile)), null, current == profile, enabled) { pick(profile) }
        }
        if (!confinable) item("codex") { Note(stringResource(R.string.newtask_agent_provider_codex_note)) }
        item("hint") { Hint(stringResource(R.string.newtask_sandbox_hint)) }
    }
}

@Composable
fun sandboxText(task: NewTask): String {
    val profile = if (task.unconfined) SandboxProfile.trusted else task.sandbox
    return profile?.let { stringResource(sandboxLabel(it)) } ?: inheritedSandboxText(task)
}

@Composable
private fun inheritedSandboxText(task: NewTask): String {
    val profile = task.inheritedSandbox ?: return stringResource(R.string.newtask_sandbox_default)
    return stringResource(R.string.native_compose_sandbox_default_resolved, stringResource(sandboxLabel(profile)))
}

private fun sandboxLabel(profile: SandboxProfile): Int =
    when (profile) {
        SandboxProfile.trusted -> R.string.sandbox_profile_trusted
        SandboxProfile.autonomous -> R.string.sandbox_profile_autonomous
        else -> R.string.sandbox_profile_standard
    }

/**
 * Which CLI works, with which model and effort. [providerNotes] say why that CLI and what it means. [execution] is the effort after
 * the plan, null where there is none.
 */
fun LazyListScope.engine(
    provider: AgentProvider?,
    model: String,
    effort: String,
    mythosAvailable: Boolean,
    onProvider: (AgentProvider) -> Unit,
    onModel: (String) -> Unit,
    onEffort: (String) -> Unit,
    providers: List<AgentProvider> = listOf(AgentProvider.claude, AgentProvider.codex),
    providerNotes: List<String> = emptyList(),
    execution: String? = null,
    onExecution: (String) -> Unit = {},
    allows: (AgentProvider) -> Boolean = { true },
) {
    item("providers") {
        FlowRow(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (option in providers) {
                val label = stringResource(providerLabel(option))
                Pick(label, provider == option, label, allows(option)) { onProvider(option) }
            }
        }
    }
    items(providerNotes) { Note(it) }
    // Without a CLI there is no telling which models it has.
    if (provider == null) return
    item("efforts") {
        Heading(stringResource(R.string.newtask_effort_label))
        FlowRow(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (option in listOf("default") + RunConfig.efforts(provider, model)) {
                val label = effortText(option)
                Pick(label, effort == option, label) { onEffort(option) }
            }
        }
    }
    if (execution != null)
        item("execution effort") {
            Heading(stringResource(R.string.newtask_execution_effort_label))
            FlowRow(Modifier.padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for (option in listOf("default") + RunConfig.efforts(provider, model)) {
                    val label = if (option == "default") stringResource(R.string.execution_effort_same_as_planning) else effortText(option)
                    Pick(label, execution == option, label) { onExecution(option) }
                }
            }
            Note(stringResource(R.string.tooltip_execution_effort_summary))
            Note(stringResource(R.string.tooltip_execution_effort_fail_body))
        }
    item("models") { Heading(stringResource(R.string.newtask_model_label)) }
    items(listOf("default") + RunConfig.pickerModels(provider, model, mythosAvailable), key = { it }) { option ->
        Choice(modelText(option, details = true), null, model == option) { onModel(option) }
    }
}

/** A list under a search field. */
@Composable
fun Searchable(title: String, content: LazyListScope.(search: String) -> Unit) {
    var search by rememberSaveable { mutableStateOf("") }
    Heading(title)
    OutlinedTextField(
        search,
        { search = it },
        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
        label = { Text(stringResource(R.string.settings_search_placeholder)) },
        singleLine = true,
    )
    LazyColumn(Modifier.fillMaxWidth()) { content(search) }
}

@Composable
fun Heading(text: String) =
    Text(
        text,
        Modifier.padding(horizontal = 20.dp, vertical = 8.dp).semantics { heading() },
        color = Palette.Bright,
        style = MaterialTheme.typography.titleMedium,
    )

@Composable
private fun Note(text: String) =
    Text(
        text,
        Modifier.padding(horizontal = 20.dp, vertical = 4.dp),
        color = Palette.Muted,
        style = MaterialTheme.typography.bodySmall,
    )

@Composable fun Hint(text: String) = Text(text, Modifier.padding(20.dp), color = Palette.Muted)

@Composable
fun Choice(name: String, detail: String?, selected: Boolean, enabled: Boolean = true, onClick: () -> Unit) =
    Column(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .selectable(selected, enabled, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 12.dp)
    ) {
        val color = if (selected) Palette.Amber else if (enabled) Palette.Ink else Palette.Muted
        Text(if (selected) "✓ $name" else name, color = color)
        if (detail != null) Text(detail, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }

fun providerLabel(provider: AgentProvider): Int =
    if (provider == AgentProvider.codex) R.string.agent_provider_codex else R.string.agent_provider_claude

/** [details]: with what it is good for and what it costs. */
@Composable
fun modelText(model: String, details: Boolean): String {
    val name = modelName(model)
    val label = name.label?.let { stringResource(it) } ?: model
    return if (details && name.tag != null) "$label · ${stringResource(name.tag)} · ${name.cost}" else label
}

@Composable
fun effortText(effort: String): String =
    when (effort) {
        "default" -> stringResource(R.string.newtask_model_default)
        "low" -> stringResource(R.string.effort_label_low)
        "medium" -> stringResource(R.string.effort_label_medium)
        "high" -> stringResource(R.string.effort_label_high)
        "xhigh" -> stringResource(R.string.effort_label_xhigh)
        "max" -> stringResource(R.string.effort_label_max)
        "ultra" -> stringResource(R.string.effort_label_ultra)
        else -> effort
    }

@Composable
fun repairText(problem: StartProblem): String {
    val reason =
        when (problem) {
            is StartProblem.Refused -> problem.reason
            is StartProblem.NotReached -> messageText(message(problem.problem))
            else -> stringResource(R.string.newtask_init_commit_unknown_reason)
        }
    return stringResource(R.string.newtask_init_commit_failed, reason)
}
