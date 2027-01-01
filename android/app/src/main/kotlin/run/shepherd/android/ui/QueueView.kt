package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.BuildStep
import run.shepherd.android.api.models.BuildStepStatus
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.plan.PlanSituation
import run.shepherd.android.plan.QueueRules
import run.shepherd.android.plan.SessionQueue
import run.shepherd.android.server.ServerConnection

/** The build queue in one line, on every tab. Tapping it opens the steps. */
@Composable
fun QueueBar(connection: ServerConnection, id: String) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val now = remember(feed, id) { PlanSituation.of(feed, id) } ?: return
    if (feed.herd.queues == null) {
        // Not knowing the queue isn't the same as having none.
        if (feed.incomplete)
            Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
                Line(stringResource(R.string.android_queue_load_failed), Palette.Amber, small = true)
            }
        return
    }
    val queue = remember(connection, id) { connection.plans.of(id) }.queue
    val rules = queue.rules(now)?.takeIf { it.queue.steps.isNotEmpty() } ?: return
    var open by rememberSaveable { mutableStateOf(false) }
    val show = stringResource(R.string.buildqueue_expand_aria)
    val progress = stringResource(R.string.buildqueue_progress_aria, rules.resolved.toString(), rules.queue.steps.size.toString())
    Row(
        Modifier.fillMaxWidth()
            .clickable(onClickLabel = show, role = Role.Button) { open = true }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            "${rules.resolved}/${rules.queue.steps.size}",
            Modifier.semantics { contentDescription = progress },
            color = Palette.Muted,
            style = MaterialTheme.typography.labelLarge,
        )
        val waiting = rules.canApprove || queue.canStart(now, rules)
        val state = if (waiting) rules.chip.lastOrNull() else null
        Text(
            state?.let { text(it) } ?: rules.focus?.title ?: stringResource(R.string.buildqueue_panel_title),
            Modifier.weight(1f),
            color = if (waiting) Palette.Amber else Palette.Ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodyMedium,
        )
        Text("▸", Modifier.semantics { contentDescription = "" }, color = Palette.Muted)
    }
    HorizontalDivider()
    if (open) QueueSheet(queue, connection.dictations, now, rules) { open = false }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun QueueSheet(queue: SessionQueue, dictations: Dictations, now: PlanSituation, rules: QueueRules, onClose: () -> Unit) =
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Palette.Panel,
    ) {
        // Stays on while a step is being written.
        var editing by rememberSaveable { mutableStateOf(false) }
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                stringResource(R.string.buildqueue_panel_title),
                Modifier.semantics { heading() },
                color = Palette.Bright,
                style = MaterialTheme.typography.titleLarge,
            )
            if (rules.chip.isNotEmpty()) Line(rules.chip.map { text(it) }.joinToString(" · "), Palette.Muted)
            queue.notice?.let { StatusLine(text(it), Palette.Amber) }
            queue.problem?.let { StatusLine(problemText(it), Palette.Red) }
            if (queue.draft != null && rules.canEdit) StepEditor(queue, dictations, rules.writes)
            else Steps(queue, now, rules, editing) { editing = !editing }
        }
    }

@Composable
private fun Steps(
    queue: SessionQueue,
    now: PlanSituation,
    rules: QueueRules,
    editing: Boolean,
    onEdit: () -> Unit,
) {
    val edits = editing && rules.canEdit && rules.writes
    val steps = rules.queue.steps
    steps.forEachIndexed { index, step ->
        StepView(index, step)
        if (edits)
            FlowRow {
                val up = stringResource(R.string.buildqueue_move_up_aria)
                val down = stringResource(R.string.buildqueue_move_down_aria)
                val remove = stringResource(R.string.buildqueue_remove_aria)
                StepButton("↑", "$up: ${step.title}", !queue.busy && index > 0) { queue.move(step.id, -1) }
                StepButton("↓", "$down: ${step.title}", !queue.busy && index < steps.lastIndex) { queue.move(step.id, 1) }
                StepButton("✕", "$remove: ${step.title}", !queue.busy) { queue.remove(step.id) }
                val edit = stringResource(R.string.buildqueue_edit)
                StepButton(edit, "$edit: ${step.title}", !queue.busy) { queue.write(step) }
            }
    }
    if (rules.canEdit && rules.writes) {
        if (edits)
            WideButton(stringResource(R.string.buildqueue_add_step), !queue.busy && steps.size < QueueRules.MAX_STEPS) {
                queue.write(null)
            }
        WideButton(
            stringResource(if (editing) R.string.buildqueue_edit_done else R.string.buildqueue_edit),
            color = Palette.Muted,
            onClick = onEdit,
        )
    }
    rules.reviewNote?.let { Line(stringResource(it), Palette.Muted) }
    if (rules.canApprove) {
        Line(
            stringResource(if (now.planning) R.string.buildqueue_approve_plan_hint else R.string.buildqueue_awaiting_hint),
            Palette.Muted,
        )
        val approve = if (now.planning) R.string.buildqueue_approve_plan else R.string.buildqueue_approve
        WideButton(stringResource(approve), !queue.busy, Palette.Green, queue::approve)
    }
    if (rules.canStart) {
        val signal =
            stringResource(if (now.planning) R.string.buildqueue_start_plan_steer else R.string.buildqueue_start_steer)
        Line(
            stringResource(
                when {
                    now.prompting -> R.string.android_plan_steer_waiting
                    now.planning -> R.string.buildqueue_start_plan_hint
                    else -> R.string.buildqueue_start_hint
                }
            ),
            Palette.Muted,
        )
        WideButton(
            stringResource(if (queue.busy) R.string.buildqueue_sending else R.string.buildqueue_start),
            queue.canStart(now, rules),
            Palette.Green,
        ) {
            queue.start(signal)
        }
    }
}

@Composable
private fun StepButton(text: String, description: String, enabled: Boolean, onClick: () -> Unit) =
    TextButton(onClick, Modifier.heightIn(min = 48.dp), enabled = enabled) {
        Text(text, Modifier.semantics { contentDescription = description })
    }

@Composable
private fun StepView(index: Int, step: BuildStep) {
    val (status, color) =
        when (step.status) {
            BuildStepStatus.pending -> R.string.buildqueue_status_pending to Palette.Muted
            BuildStepStatus.active -> R.string.buildqueue_status_active to Palette.Amber
            BuildStepStatus.done -> R.string.buildqueue_status_done to Palette.Green
            BuildStepStatus.skipped -> R.string.buildqueue_status_skipped to Palette.Muted
            BuildStepStatus.unknown_default_open_api -> R.string.android_unknown to Palette.Muted
        }
    Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
        Text(
            "${index + 1}. ${step.title}",
            color = Palette.Bright,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.bodyLarge,
        )
        if (step.detail.isNotBlank()) Line(step.detail)
        Line(stringResource(status), color, small = true)
    }
}

@Composable
private fun StepEditor(queue: SessionQueue, dictations: Dictations, writes: Boolean) {
    val draft = queue.draft ?: return
    val voice =
        remember(queue, dictations) {
            dictations.detached({ queue.draft?.detail.orEmpty() }) { queue.edit(queue.draft?.title.orEmpty(), it) }
        }
    val title = stringResource(R.string.buildqueue_step_title_aria)
    OutlinedTextField(
        draft.title,
        { queue.edit(it, draft.detail) },
        Modifier.fillMaxWidth(),
        readOnly = queue.busy,
        label = { Text(title) },
        maxLines = 4,
    )
    OutlinedTextField(
        voice.field.value,
        voice.field::edit,
        Modifier.fillMaxWidth(),
        readOnly = queue.busy || voice.active,
        label = { Text(stringResource(R.string.buildqueue_step_detail_placeholder)) },
        minLines = 3,
        maxLines = 10,
    )
    DictationBar(dictations, voice, enabled = !queue.busy)
    val valid = QueueRules.valid(draft.title, draft.detail)
    WideButton(stringResource(R.string.common_save), writes && valid && !queue.busy && !voice.active, onClick = queue::saveDraft)
    WideButton(stringResource(R.string.common_cancel), !queue.busy, Palette.Muted, queue::discard)
}
