package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.Session
import run.shepherd.android.epics.EpicControl
import run.shepherd.android.epics.EpicDigest
import run.shepherd.android.epics.EpicRules
import run.shepherd.android.epics.EpicSettings
import run.shepherd.android.epics.EpicText
import run.shepherd.android.epics.isReady
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.task.RunConfig
import run.shepherd.android.task.TaskDraft

/**
 * One step of an epic (`IOSEpicChildSheet.swift`). [onStart] prepares its task in the New Task form; null for an epic
 * that can't be worked on from here.
 */
@Composable
fun ChildSheet(
    digest: EpicDigest,
    child: EpicChild,
    session: Session?,
    live: Boolean,
    onDismiss: () -> Unit,
    onOpenSession: (String) -> Unit,
    onStart: ((TaskDraft) -> Unit)?,
) {
    val link = rememberLinkOpener()
    HeldSheet(false, onDismiss) {
        Scrolling {
            val epic = digest.epic
            Line(
                listOf(
                        stringResource(R.string.native_ios_epic_step, (child.order + 1).toString(), digest.total.toString()),
                        stringResource(EpicText.state(child)),
                        "${HerdPartition.repoName(epic.repoPath)} #${child.number}",
                    )
                    .joinToString(" · "),
                Palette.Muted,
                small = true,
            )
            SheetTitle(child.title)
            digest.chain(child.number)?.let { ChainStrip(it) }
            val elsewhere = child.elsewhere
            when {
                session != null -> {
                    val task = EpicRules.task(child, session)
                    WideButton(
                        if (task != null) stringResource(R.string.native_ios_epic_open_task, task)
                        else stringResource(R.string.native_ios_epic_open_session)
                    ) {
                        onDismiss()
                        onOpenSession(session.id)
                    }
                }
                elsewhere != null ->
                    Line(
                        if (elsewhere.sessionId == null) stringResource(R.string.native_ios_epic_machine_pending, elsewhere.host.name)
                        else stringResource(R.string.epic_sessionless_elsewhere, child.number.toString(), elsewhere.host.name),
                        Palette.Muted,
                    )
                child.sessionId != null -> Line(stringResource(R.string.native_ios_epic_session_unavailable), Palette.Muted)
                onStart != null && EpicRules.canStart(child) -> {
                    // A CLI this app doesn't know can't be preselected.
                    val cli = epic.run.agentProvider?.takeIf { it != AgentProvider.unknown_default_open_api }
                    val draft = issueTask(epic.repoPath, EpicRules.issue(child), cli)
                    WideButton(
                        stringResource(if (child.isReady) R.string.native_ios_epic_start_child else R.string.native_ios_epic_start_anyway),
                        live,
                        Palette.Green,
                    ) {
                        onStart(draft)
                    }
                }
            }
            EpicRules.prUrl(child)?.let { url ->
                WideButton(stringResource(R.string.native_ios_epic_open_pr, EpicRules.prNumber(child).toString()), color = Palette.Muted) { link(url) }
            }
            EpicRules.safeUrl(child.url)?.let { url ->
                WideButton(stringResource(R.string.native_ios_epic_open_issue), color = Palette.Muted) { link(url) }
            }
            if (child.body.isNotBlank()) {
                Title(stringResource(R.string.native_ios_epic_description))
                Markdown(child.body, link)
            }
        }
    }
}

/** How the epic runs; starts it if it isn't running yet (`IOSEpicSettingsSheet.swift`). */
@Composable
fun EpicSettingsSheet(connection: ServerConnection, control: EpicControl, epic: Epic, live: Boolean, onDismiss: () -> Unit) {
    val start = remember { epic.run.status == EpicRunStatus.idle }
    val running = epic.run.status == EpicRunStatus.running
    var values by remember { mutableStateOf(EpicSettings(epic.run)) }
    var sent by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        control.readMachines()
        connection.newTask.loadSettings()
    }
    // Stays open for a question or a failure.
    LaunchedEffect(sent, control.busy, control.takeover, control.feedback) {
        if (!sent || control.busy) return@LaunchedEffect
        sent = false
        if (control.takeover == null && control.feedback == null) onDismiss()
    }
    // Started after the question.
    LaunchedEffect(running) { if (start && running) onDismiss() }
    val mythos = connection.newTask.mythosAvailable
    val enabled = live && !control.busy
    HeldSheet(control.busy, onDismiss) {
        Scrolling {
            SheetTitle(stringResource(if (start) R.string.native_ios_epic_start else R.string.native_ios_epic_settings))
            ModePicks(values.mode, enabled) { values = values.copy(mode = it) }
            Line(
                stringResource(
                    if (values.mode == EpicRunPatch.Mode.attended) R.string.native_ios_epic_attended_hint else R.string.native_ios_epic_auto_hint
                ),
                Palette.Muted,
                small = true,
            )
            Agent(values, enabled, mythos) { values = it }
            Machines(control, epic, values, enabled) { values = values.copy(machine = it) }
            CheckRow(values.ignoreCeiling, enabled && (start || running), { values = values.copy(ignoreCeiling = it) }) {
                Line(stringResource(R.string.native_ios_epic_ignore_ceiling))
            }
            if (control.busy) LinearProgressIndicator()
            control.feedback?.let { FeedbackLine(it, control::clearFeedback) }
            WideButton(stringResource(if (start) R.string.native_ios_epic_start else R.string.common_save), enabled, Palette.Green) {
                control.clearFeedback()
                control.update(values.patch(epic.run, start, running))
                sent = true
            }
        }
    }
}

@Composable
private fun Agent(values: EpicSettings, enabled: Boolean, mythos: Boolean, onChange: (EpicSettings) -> Unit) {
    val provider = values.provider
    var choosing by rememberSaveable(provider) { mutableStateOf(false) }
    Title(stringResource(R.string.epic_provider_label))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (option in listOf(null, AgentProvider.claude, AgentProvider.codex)) {
            val name = stringResource(option?.let(::providerLabel) ?: R.string.epic_provider_inherit)
            Pick(name, provider == option, name, enabled) { onChange(values.copy(provider = option).fitting(mythos)) }
        }
    }
    // Without a CLI there is no telling which models it has.
    if (provider == null) return
    val model = values.model ?: "default"
    Title(stringResource(R.string.epic_effort_label))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (option in listOf("default") + RunConfig.efforts(provider, model)) {
            val name = effortText(option)
            Pick(name, (values.effort ?: "default") == option, name, enabled) { onChange(values.copy(effort = option.takeIf { it != "default" })) }
        }
    }
    Setting(stringResource(R.string.epic_model_label), modelText(model, details = false), enabled) { choosing = !choosing }
    if (choosing)
        Column(Modifier.selectableGroup()) {
            for (option in listOf("default") + RunConfig.pickerModels(provider, model, mythos))
                Choice(modelText(option, details = true), null, option == model) {
                    choosing = false
                    onChange(values.copy(model = option.takeIf { it != "default" }).fitting(mythos))
                }
        }
}

@Composable
private fun Machines(control: EpicControl, epic: Epic, values: EpicSettings, enabled: Boolean, onPick: (String?) -> Unit) {
    val options = EpicRules.machines(control.machines, epic.run.machine, epic.children.mapNotNull { it.elsewhere?.host })
    if (options.isEmpty()) return
    Title(stringResource(R.string.epic_machine_label))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (option in options) {
            val name = text(option.label)
            Pick(name, values.machine == option.id, name, enabled) { onPick(option.id) }
        }
    }
    Line(stringResource(R.string.tooltip_epic_machine_summary), Palette.Muted, small = true)
}
