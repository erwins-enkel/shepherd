package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.InputChip
import androidx.compose.material3.InputChipDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.machines.Explanation
import run.shepherd.android.machines.MachineRefusal
import run.shepherd.android.machines.MachineWords
import run.shepherd.android.task.NewTask

/**
 * Where the task will run, what it needs and why (`IOSRunOnControls.swift`). Nothing when there is no choice.
 * [movable]: the place can be changed.
 */
@Composable
fun RunOnSection(
    task: NewTask,
    places: TaskServers,
    enabled: Boolean,
    movable: Boolean,
    onSheet: (NewTaskSheet) -> Unit,
    onExplain: (Explanation) -> Unit,
) {
    val runOn = task.runOn
    if (!runOn.active && !runOn.previewFailed) {
        // The server has no machines, but another one has the repository too.
        if (places.others.isNotEmpty())
            Setting(stringResource(R.string.newtask_runon_label), places.current.profile.name, movable) { onSheet(NewTaskSheet.RunOn) }
        return
    }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Explained(MachineWords.runOnExplanation, onExplain) {
            val machine = runOn.picked?.let { text(MachineWords.machine(it, runOn.needsClone(it))) }
            Column(Modifier.weight(1f)) {
                Setting(stringResource(R.string.newtask_runon_label), machine ?: stringResource(R.string.newtask_runon_auto), movable) {
                    onSheet(NewTaskSheet.RunOn)
                }
            }
        }
        Requirements(task, enabled) { onSheet(NewTaskSheet.Requirement) }
        Derived(task, enabled, onExplain)
        runOn.elsewhere?.let { machine ->
            Quiet(stringResource(R.string.newtask_runon_notice, machine.name, task.baseBranch.orEmpty()))
            if (runOn.needsClone(machine)) Quiet(text(MachineWords.cloneNotice(machine.name, task.draft.repo.orEmpty())))
        }
    }
}

@Composable
private fun Quiet(text: String) = Text(text, color = Palette.Muted)

@Composable
private fun Requirements(task: NewTask, enabled: Boolean, onAdd: () -> Unit) {
    val needed = task.runOn.requirements
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        Text(stringResource(R.string.newtask_requirements_label), color = Palette.Muted)
        if (needed.isEmpty()) Text(stringResource(R.string.newtask_requirements_none), color = Palette.Muted)
        for (need in needed) {
            val name = text(MachineWords.capability(need.value))
            val remove = stringResource(R.string.newtask_requirements_remove, name)
            InputChip(
                selected = false,
                onClick = { task.require(needed - need) },
                label = { Text(name, Modifier.semantics { contentDescription = remove }) },
                enabled = enabled,
                trailingIcon = { Text("×", Modifier.clearAndSetSemantics {}) },
                colors = InputChipDefaults.inputChipColors(labelColor = Palette.Ink, trailingIconColor = Palette.Muted),
            )
        }
        val add = stringResource(R.string.newtask_requirements_add_aria)
        TextButton(onAdd, enabled = enabled) {
            Text(stringResource(R.string.newtask_requirements_add), Modifier.semantics { contentDescription = add })
        }
    }
}

/** What the server read from the task, or what it couldn't tell. */
@Composable
private fun Derived(task: NewTask, enabled: Boolean, onExplain: (Explanation) -> Unit) {
    val runOn = task.runOn
    if (runOn.pending) return StatusLine(stringResource(R.string.newtask_derive_pending), Palette.Muted)
    val read = runOn.derivation ?: return
    val line =
        when (read.status) {
            RequirementsDerivation.Status.derived ->
                if (runOn.requirements.isEmpty()) stringResource(R.string.newtask_derive_none)
                else stringResource(R.string.newtask_derive_found, text(MachineWords.capabilities(runOn.requirements.map { it.value })))
            RequirementsDerivation.Status.unclear -> stringResource(R.string.newtask_derive_question)
            RequirementsDerivation.Status.failed -> stringResource(R.string.newtask_derive_failed)
            RequirementsDerivation.Status.skipped,
            RequirementsDerivation.Status.unknown_default_open_api -> return
        }
    Explained(MachineWords.derivedExplanation, onExplain) {
        Column(Modifier.weight(1f)) {
            StatusLine(line, if (read.status == RequirementsDerivation.Status.derived) Palette.Muted else Palette.Amber)
        }
    }
    if (read.status != RequirementsDerivation.Status.unclear) return
    // It can always be that the task needs nothing of this.
    for (option in (read.options.orEmpty() + listOf(emptyList())).distinct()) {
        val name = if (option.isEmpty()) stringResource(R.string.newtask_derive_option_none) else text(MachineWords.capabilities(option.map { it.value }))
        WideButton(name, enabled) { task.require(option) }
    }
}

/** Where it will run and why, or why it won't. It sits by the start, where it can't be overlooked. */
@Composable
fun Placed(task: NewTask, onExplain: (Explanation) -> Unit) {
    val runOn = task.runOn
    if (!runOn.active && !runOn.previewFailed) return
    if (runOn.previewFailed) return StatusLine(stringResource(R.string.placement_preview_failed), Palette.Amber)
    // What the task needs decides about it, and that line is above.
    if (runOn.pending || runOn.unclear) return
    val preview = runOn.preview ?: return StatusLine(stringResource(R.string.placement_choosing), Palette.Muted)
    preview.refusal?.let { return StatusLine(text(MachineWords.refusal(MachineRefusal(it))), Palette.Red) }
    val placement = preview.placement ?: return
    val wait = preview.wait
    val explanation = if (wait == null) MachineWords.explanation(placement) else MachineWords.waitExplanation(placement, wait)
    Explained(explanation, onExplain) {
        val color: Color = if (wait == null) Palette.Green else Palette.Amber
        Column(Modifier.weight(1f)) {
            StatusLine(text(if (wait == null) MachineWords.runsOn(placement) else MachineWords.waits(placement, wait)), color)
        }
    }
}

@Composable
fun RunOnSheet(task: NewTask, places: TaskServers, onMove: (TaskMove) -> Unit, onDismiss: () -> Unit) {
    val runOn = task.runOn
    // The one picked before counts as long as it isn't known which there are.
    val machines = (runOn.machines + listOfNotNull(runOn.picked)).distinctBy { it.instanceId }
    Heading(stringResource(R.string.newtask_runon_label))
    LazyColumn {
        item("auto") {
            if (runOn.active || runOn.previewFailed)
                Choice(stringResource(R.string.newtask_runon_auto), null, runOn.picked == null) {
                    task.pickMachine(null)
                    onDismiss()
                }
            else Choice(places.current.profile.name, null, selected = true, onClick = onDismiss)
        }
        items(machines, key = { it.instanceId }) { machine ->
            Choice(text(MachineWords.machine(machine, runOn.needsClone(machine))), null, machine.instanceId == runOn.picked?.instanceId) {
                task.pickMachine(machine)
                onDismiss()
            }
        }
        items(places.others, key = { it.profile.id.toString() }) { server ->
            Choice(server.profile.name, null, selected = false) {
                onDismiss()
                places.moveTo(server)?.let(onMove)
            }
        }
    }
}

@Composable
fun RequirementSheet(task: NewTask, onDismiss: () -> Unit) {
    val needed = task.runOn.requirements
    val options: List<Capability> = MachineWords.requirementOptions - needed.toSet()
    Heading(stringResource(R.string.newtask_requirements_add_aria))
    LazyColumn {
        items(options, key = { it.value }) { option ->
            Choice(text(MachineWords.capability(option.value)), null, selected = false) {
                task.require(needed + option)
                onDismiss()
            }
        }
    }
}
