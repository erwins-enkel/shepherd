package run.shepherd.android.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts.OpenMultipleDocuments
import androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia
import androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.api.models.SpawnPhase
import run.shepherd.android.dictation.Dictation
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.task.AttachmentRow
import run.shepherd.android.task.Attachments
import run.shepherd.android.task.Blocker
import run.shepherd.android.task.ContentFile
import run.shepherd.android.task.NewTask
import run.shepherd.android.task.Outcome
import run.shepherd.android.task.Starting
import run.shepherd.android.task.UploadState

enum class NewTaskSheet {
    Repo,
    Branch,
    Issue,
    Engine,
}

/** Writes and starts a task. [onStarted] opens its session. */
@Composable
fun NewTaskScreen(connection: ServerConnection, onBack: () -> Unit, onStarted: (String) -> Unit) {
    val task = connection.newTask
    val voice = remember(connection) { connection.dictations.of("", { task.draft.prompt }, task::write) }
    DisposableEffect(task) {
        task.enter()
        onDispose { task.leave() }
    }
    val close = {
        task.close()
        onBack()
    }
    BackHandler(onBack = close)
    val outcome = task.outcome
    LaunchedEffect(outcome) { 
        if (outcome is Outcome.Started) {
            task.close()
            onStarted(outcome.session)
        }
    }
    var sheet by rememberSaveable { mutableStateOf<NewTaskSheet?>(null) }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                val back = stringResource(R.string.issuedetail_back)
                TextButton(close) {
                    Text("‹", Modifier.semantics { contentDescription = back }, style = MaterialTheme.typography.headlineMedium)
                }
                Text(
                    stringResource(R.string.newtask_title),
                    Modifier.semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleLarge,
                )
            }
            when (outcome) {
                is Outcome.Started -> Loading()
                is Outcome.Held -> Ended(heldText(outcome.task), close)
                is Outcome.Elsewhere -> Ended(stringResource(R.string.android_newtask_elsewhere, outcome.machine), close)
                is Outcome.Failed,
                null -> {
                    Column(
                        Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Form(task, voice) { sheet = it }
                    }
                    HorizontalDivider()
                    Footer(connection.dictations, voice, task)
                }
            }
        }
    }
    sheet?.let { NewTaskSheet(it, task) { sheet = null } }
}

/** The task is on its way, but there is no session to open. */
@Composable
private fun Ended(text: String, onClose: () -> Unit) =
    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
        StatusLine(text, Palette.Amber)
        WideButton(stringResource(R.string.common_close), onClick = onClose)
    }

@Composable
private fun Form(task: NewTask, voice: Dictation, onSheet: (NewTaskSheet) -> Unit) {
    val draft = task.draft
    val editable = task.starting == null
    if (task.restored)
        FlowRow(verticalArrangement = Arrangement.Center, itemVerticalAlignment = Alignment.CenterVertically) {
            Text(stringResource(R.string.newtask_draft_restored), color = Palette.Muted)
            TextButton(task::discard, enabled = editable && !voice.active) { Text(stringResource(R.string.newtask_draft_discard)) }
        }
    OutlinedTextField(
        voice.field.value,
        voice.field::edit,
        Modifier.fillMaxWidth(),
        enabled = editable,
        readOnly = voice.active,
        label = { Text(stringResource(R.string.newtask_prompt_label)) },
        placeholder = { Text(stringResource(R.string.newtask_prompt_placeholder)) },
        minLines = 5,
        maxLines = 12,
    )
    Files(task, editable)
    val repos = task.repos.value.orEmpty()
    Setting(
        stringResource(R.string.newtask_repo_label),
        repos.firstOrNull { it.path == draft.repo }?.name ?: draft.repo?.substringAfterLast('/') ?: "–",
        editable,
    ) {
        onSheet(NewTaskSheet.Repo)
    }
    task.repos.problem?.let { Failure(it, retry = task::load) }
    val base = task.baseBranch
    Setting(stringResource(R.string.newtask_branch_label), base ?: stringResource(R.string.settings_loading), editable && base != null) {
        onSheet(NewTaskSheet.Branch)
    }
    if (task.branches.problem != null)
        Unread(stringResource(R.string.android_newtask_branches_failed, base.orEmpty()), task::load)
    if (task.baseMissing || task.repairing) Repair(task, editable)
    Setting(
        stringResource(R.string.tasktip_issue),
        draft.issue?.ref?.run { "#$number $title" } ?: stringResource(R.string.native_compose_issue_choose),
        editable && draft.repo != null,
    ) {
        onSheet(NewTaskSheet.Issue)
    }
    if (draft.issue != null)
        TextButton(task::unlink, enabled = editable) { Text(stringResource(R.string.newtask_issue_remove_aria)) }
    Setting(stringResource(R.string.newtask_model_label), engineText(task), editable) { onSheet(NewTaskSheet.Engine) }
    if (task.settings.problem != null || task.config.problem != null)
        Unread(stringResource(R.string.android_newtask_defaults_failed), task::load)
    Guard(stringResource(R.string.newtask_plan_gate_label), task.planGate, draft.planGate == null, editable, task::pickPlanGate)
    Guard(stringResource(R.string.newtask_autopilot_label), task.autopilot, draft.autopilot == null, editable, task::pickAutopilot)
}

@Composable
private fun engineText(task: NewTask): String {
    val run = task.run
    if (task.settings.loading || task.config.loading) return stringResource(R.string.settings_loading)
    val provider = run.provider ?: return stringResource(R.string.native_compose_repo_default_unknown)
    return listOfNotNull(
            stringResource(providerLabel(provider)),
            run.model?.let { modelText(it, details = false) },
            run.effort?.takeIf { it != "default" }?.let { effortText(it) },
        )
        .joinToString(" · ")
}

/** Something the operator can go on without. */
@Composable
private fun Unread(text: String, onRetry: () -> Unit) =
    Column {
        StatusLine(text, Palette.Amber)
        TextButton(onRetry) { Text(stringResource(R.string.common_retry)) }
    }

@Composable
private fun Repair(task: NewTask, editable: Boolean) =
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        StatusLine(stringResource(R.string.newtask_base_missing), Palette.Amber)
        task.repairProblem?.let { StatusLine(repairText(it), Palette.Red) }
        WideButton(
            stringResource(if (task.repairing) R.string.newtask_init_commit_running else R.string.newtask_init_commit),
            enabled = editable && !task.repairing,
            onClick = task::repair,
        )
    }

/** One choice and what it is now. A tap changes it. */
@Composable
fun Setting(label: String, value: String, enabled: Boolean, onClick: () -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .clickable(enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = Palette.Muted)
        Text(value, Modifier.weight(1f), color = Palette.Ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Text("▾", Modifier.clearAndSetSemantics {}, color = Palette.Muted)
    }

/** [on] is null while the repo's own setting is unknown. */
@Composable
fun Guard(label: String, on: Boolean?, inherited: Boolean, enabled: Boolean, onPick: (Boolean) -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .toggleable(on == true, enabled = enabled, role = Role.Switch, onValueChange = onPick)
            .heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, color = Palette.Ink)
            if (inherited)
                Text(
                    stringResource(
                        when (on) {
                            true -> R.string.newtask_autopilot_repo_default_on
                            false -> R.string.newtask_autopilot_repo_default_off
                            null -> R.string.native_compose_repo_default_unknown
                        }
                    ),
                    color = Palette.Muted,
                    style = MaterialTheme.typography.bodySmall,
                )
        }
        Switch(on == true, null, enabled = enabled)
    }

@Composable
private fun Files(task: NewTask, editable: Boolean) {
    val content = LocalContext.current.contentResolver
    val media =
        rememberLauncherForActivityResult(PickMultipleVisualMedia(Attachments.MAX_FILES)) { picked ->
            task.attach(picked.map { ContentFile(content, it) })
        }
    val documents =
        rememberLauncherForActivityResult(OpenMultipleDocuments()) { picked ->
            task.attach(picked.map { ContentFile(content, it) })
        }
    for (row in task.attachments.rows) FileRow(row, editable, { task.attachments.retry(row.id) }) { task.detach(row.id) }
    if (task.leftOut > 0)
        StatusLine(
            stringResource(
                R.string.android_newtask_too_many_files,
                Attachments.MAX_FILES.toString(),
                task.leftOut.toString(),
            ),
            Palette.Amber,
        )
    val room = editable && task.attachments.rows.size < Attachments.MAX_FILES
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton({ media.launch(PickVisualMediaRequest(PickVisualMedia.ImageAndVideo)) }, enabled = room) {
            Text("+ ${stringResource(R.string.native_compose_photos)}")
        }
        TextButton({ documents.launch(arrayOf("*/*")) }, enabled = room) {
            Text("+ ${stringResource(R.string.native_compose_files)}")
        }
    }
}

@Composable
private fun FileRow(row: AttachmentRow, editable: Boolean, onRetry: () -> Unit, onRemove: () -> Unit) {
    val state = row.state
    val preparing = stringResource(R.string.native_compose_upload_preparing)
    val name = row.file.name.ifEmpty { if (state == UploadState.Copying) preparing else "–" }
    Column {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (state == UploadState.Uploaded) "✓ $name" else name,
                Modifier.weight(1f),
                color = Palette.Ink,
                maxLines = 1,
                overflow = TextOverflow.MiddleEllipsis,
            )
            if (row.canRetry) TextButton(onRetry, enabled = editable) { Text(stringResource(R.string.common_retry)) }
            val remove = stringResource(R.string.native_ios_attachment_remove, name)
            TextButton(onRemove, enabled = editable) { Text("✕", Modifier.semantics { contentDescription = remove }) }
        }
        when (state) {
            UploadState.Uploading -> {
                val size = row.file.size
                LinearProgressIndicator({ if (size == 0L) 0f else row.sent.toFloat() / size }, Modifier.fillMaxWidth())
            }
            is UploadState.Failed -> StatusLine(problemText(state.problem, name), Palette.Red)
            else -> Unit
        }
    }
}

/** What stands in the way, or how the start is going, next to the button. */
@Composable
private fun Footer(dictations: Dictations, voice: Dictation, task: NewTask) =
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val starting = task.starting
        val blocker = task.blocker
        val ready = blocker == null && !voice.active
        if (starting != null) Progress(starting)
        else {
            DictationBar(dictations, voice, enabled = true)
            (task.outcome as? Outcome.Failed)?.let { StatusLine(problemText(it.problem), Palette.Red) }
            if (blocker != null) StatusLine(blockerText(blocker, task), Palette.Muted)
            // An unanswered attempt is only repeated as it was.
            if (task.holdLikely && task.draft.attempt == null) {
                WideButton(stringResource(R.string.newtask_hold_for_reset), enabled = ready) { task.start() }
                WideButton(stringResource(R.string.newtask_submit_anyway), enabled = ready) { task.start(force = true) }
            } else WideButton(stringResource(R.string.native_compose_start), enabled = ready) { task.start() }
        }
    }

@Composable
private fun Progress(starting: Starting) {
    val seconds by
        produceState(0L, starting.since) {
            while (true) {
                value = (System.currentTimeMillis() - starting.since).coerceAtLeast(0) / 1000
                delay(1.seconds)
            }
        }
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.weight(1f)) {
            StatusLine(stringResource(phaseLabel(starting.phase)), Palette.Amber)
        }
        // Not read out every second.
        Text(stringResource(R.string.newtask_spawn_seconds, seconds.toString()), Modifier.clearAndSetSemantics {}, color = Palette.Muted)
    }
    LinearProgressIndicator(Modifier.fillMaxWidth())
    when {
        seconds >= 45 -> StatusLine(stringResource(R.string.newtask_spawn_stale), Palette.Amber)
        seconds >= 10 -> StatusLine(stringResource(R.string.newtask_spawn_slow), Palette.Muted)
    }
}

private fun phaseLabel(phase: SpawnPhase?): Int =
    when (phase) {
        SpawnPhase.base -> R.string.newtask_spawn_phase_base
        SpawnPhase.worktree -> R.string.newtask_spawn_phase_worktree
        SpawnPhase.prompt -> R.string.newtask_spawn_phase_prompt
        SpawnPhase.launch -> R.string.newtask_spawn_phase_launch
        SpawnPhase.agent -> R.string.newtask_spawn_phase_agent
        SpawnPhase.unknown_default_open_api,
        null -> R.string.newtask_spawning
    }

@Composable
private fun blockerText(blocker: Blocker, task: NewTask): String =
    when (blocker) {
        Blocker.Starting -> stringResource(R.string.newtask_spawning)
        Blocker.Uploading -> {
            val progress = task.attachments.progress
            if (progress == null) stringResource(R.string.native_compose_upload_preparing)
            else
                listOf(
                        stringResource(R.string.newtask_uploading),
                        stringResource(R.string.newtask_upload_file_count, progress.current.toString(), progress.total.toString()),
                        stringResource(R.string.newtask_upload_percent, progress.percent.toString()),
                    )
                    .joinToString(" · ")
        }
        Blocker.UploadFailed -> stringResource(R.string.newtask_readiness_upload_failed)
        Blocker.Repairing -> stringResource(R.string.newtask_readiness_repairing)
        Blocker.NoRepo ->
            stringResource(if (task.repos.loading) R.string.settings_loading else R.string.newtask_readiness_no_repo)
        Blocker.Loading -> stringResource(R.string.android_newtask_loading)
        Blocker.BaseMissing -> stringResource(R.string.newtask_readiness_base_missing)
        Blocker.EmptyPrompt -> stringResource(R.string.newtask_readiness_empty_prompt)
    }
