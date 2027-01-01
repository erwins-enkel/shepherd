package run.shepherd.android.ui

import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.AssistChipDefaults
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.content.edit
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.Session
import run.shepherd.android.chat.SteerSend
import run.shepherd.android.chat.SteerSend.Phase
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.steers.ServerSteers
import run.shepherd.android.steers.SteerRules
import run.shepherd.android.steers.title

/** The saved steers of [session] in one row, and the way to all of them. [enabled]: one may be sent now. */
@Composable
fun SteerBar(steers: ServerSteers, dictations: Dictations, session: Session, send: SteerSend?, enabled: Boolean, onSend: (ComposeSteer) -> Unit) {
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(steers, lifecycle) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { steers.load() } }
    var open by rememberSaveable { mutableStateOf(false) }
    val context = LocalContext.current
    val preferences = remember(context) { context.getSharedPreferences("steers", Context.MODE_PRIVATE) }
    var iconsOnly by remember(preferences) { mutableStateOf(preferences.getBoolean(ICONS_ONLY, false)) }
    val bar = steers.barSteers(session)
    // The panel says it too, but without steers there is little reason to open it.
    if (steers.steers == null) LoadProblem(steers)
    Row(verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (steer in bar) SteerChip(steer, iconsOnly, send?.phase?.takeIf { send.id == steer.id }, enabled) { onSend(steer) }
        }
        val all = stringResource(R.string.native_ios_steers_all)
        TextButton({ open = true }, Modifier.heightIn(min = 48.dp)) {
            Text(if (bar.isEmpty()) all else "⋯", Modifier.semantics { contentDescription = all })
        }
    }
    if (open) {
        val onIconsOnly = { on: Boolean ->
            iconsOnly = on
            preferences.edit { putBoolean(ICONS_ONLY, on) }
        }
        SteerPanel(steers, dictations, bar, send, enabled, onSend, iconsOnly, onIconsOnly) { open = false }
    }
}

/** How this phone shows the bar, whatever the server. */
private const val ICONS_ONLY = "iconsOnly"

@Composable
private fun SteerChip(steer: ComposeSteer, iconsOnly: Boolean, phase: Phase?, enabled: Boolean, onClick: () -> Unit) {
    val sent = phase == Phase.Sent
    val description = stringResource(if (sent) R.string.native_ios_steers_sent else R.string.steerbar_send_aria, steer.label)
    val mark =
        when (phase) {
            Phase.Sending -> "… "
            Phase.Sent -> "✓ "
            is Phase.Failed -> "! "
            null -> ""
        }
    val color =
        when (phase) {
            Phase.Sent -> Palette.Green
            is Phase.Failed -> Palette.Red
            else -> Palette.Ink
        }
    AssistChip(
        onClick,
        { Text(mark + steer.title(iconsOnly), maxLines = 1) },
        Modifier.semantics {
            contentDescription = description
            if (sent) liveRegion = LiveRegionMode.Polite
        },
        enabled,
        colors = AssistChipDefaults.assistChipColors(labelColor = color),
    )
}

@Composable
private fun LoadProblem(steers: ServerSteers) {
    val problem = steers.loadProblem ?: return
    StatusLine(stringResource(R.string.native_ios_steers_load_failed, messageText(message(problem))), Palette.Red)
}

/** Every steer of this session's bar. A tap sends one and closes the panel; editing changes them instead. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SteerPanel(
    steers: ServerSteers,
    dictations: Dictations,
    bar: List<ComposeSteer>,
    send: SteerSend?,
    enabled: Boolean,
    onSend: (ComposeSteer) -> Unit,
    iconsOnly: Boolean,
    onIconsOnly: (Boolean) -> Unit,
    onClose: () -> Unit,
) {
    var editing by rememberSaveable { mutableStateOf(false) }
    // Not the one a chip sent just before.
    var tapped by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(send) { if (send?.phase == Phase.Sent && send.id == tapped) onClose() }
    ModalBottomSheet(
        onDismissRequest = onClose,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Palette.Panel,
    ) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val draft = steers.draft
            if (draft != null) SteerEditor(steers, dictations, draft)
            else {
                SheetTitle(stringResource(R.string.native_ios_steers_title))
                LoadProblem(steers)
                SaveProblem(steers)
                (send?.phase as? Phase.Failed)?.let { StatusLine(steerProblemText(it.problem), Palette.Red) }
                if (steers.steers == null && steers.loadProblem == null) Loading()
                if (steers.steers != null && bar.isEmpty()) Line(stringResource(R.string.native_ios_steers_empty), Palette.Muted)
                bar.forEachIndexed { index, steer ->
                    SteerRow(steer, sending = send?.id == steer.id && send.phase == Phase.Sending, enabled && !editing) {
                        tapped = steer.id
                        onSend(steer)
                    }
                    if (editing) SteerTools(steers, steer, bar.getOrNull(index - 1), bar.getOrNull(index + 1))
                }
                if (editing)
                    Guard(stringResource(R.string.native_ios_steers_icon_only), iconsOnly, inherited = false, enabled = true, onIconsOnly)
                if (steers.steers != null) {
                    if (editing || bar.isEmpty())
                        WideButton(stringResource(R.string.native_ios_steers_add), !steers.saving) { steers.write(null) }
                    if (bar.isNotEmpty())
                        WideButton(
                            stringResource(if (editing) R.string.native_ios_steers_edit_done else R.string.native_ios_steers_edit),
                            color = Palette.Muted,
                        ) {
                            editing = !editing
                        }
                }
            }
        }
    }
}

@Composable
private fun SteerRow(steer: ComposeSteer, sending: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val send = stringResource(R.string.steerbar_send_aria, steer.label)
    Column(
        Modifier.fillMaxWidth()
            .clickable(enabled, onClickLabel = send, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(vertical = 4.dp)
    ) {
        Text(
            if (sending) "… ${steer.title}" else steer.title,
            color = Palette.Bright,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.bodyLarge,
        )
        Text(
            steer.text,
            color = Palette.Muted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodySmall,
        )
    }
}

@Composable
private fun SteerTools(steers: ServerSteers, steer: ComposeSteer, above: ComposeSteer?, below: ComposeSteer?) {
    var deleting by remember { mutableStateOf(false) }
    val free = !steers.saving
    FlowRow {
        Tool("↑", stringResource(R.string.android_steers_move_up, steer.label), free && above != null) {
            above?.let { steers.move(steer.id, it.id, after = false) }
        }
        Tool("↓", stringResource(R.string.android_steers_move_down, steer.label), free && below != null) {
            below?.let { steers.move(steer.id, it.id, after = true) }
        }
        Tool("✕", "${stringResource(R.string.native_ios_steers_delete)}: ${steer.label}", free) { deleting = true }
        Tool(
            stringResource(R.string.native_ios_steers_edit_one),
            stringResource(R.string.native_ios_steers_edit_aria, steer.label),
            free,
        ) {
            steers.write(steer)
        }
    }
    if (deleting)
        AlertDialog(
            onDismissRequest = { deleting = false },
            title = { Text(steer.title) },
            text = { Text(stringResource(R.string.steerseditor_remove_confirm)) },
            confirmButton = {
                TextButton(
                    {
                        deleting = false
                        steers.remove(steer.id)
                    },
                    colors = ButtonDefaults.textButtonColors(contentColor = Palette.Red),
                ) {
                    Text(stringResource(R.string.native_ios_steers_delete))
                }
            },
            dismissButton = { TextButton({ deleting = false }) { Text(stringResource(R.string.common_cancel)) } },
        )
}

@Composable
private fun Tool(text: String, description: String, enabled: Boolean, onClick: () -> Unit) =
    TextButton(onClick, Modifier.heightIn(min = 48.dp), enabled = enabled) {
        Text(text, Modifier.semantics { contentDescription = description })
    }

/** Name, emoji, prompt and places. Which repos and CLIs it is for stays as it is. */
@Composable
private fun SteerEditor(steers: ServerSteers, dictations: Dictations, draft: ServerSteers.Draft) {
    val voice = remember(steers, dictations, steers.writing) { dictations.detached(steers.text()) }
    val steer = draft.steer
    val free = !steers.saving
    SheetTitle(stringResource(if (draft.isNew) R.string.native_ios_steers_add else R.string.native_ios_steers_edit_title))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        OutlinedTextField(
            steer.emoji.orEmpty(),
            { steers.edit { copy(emoji = it) } },
            Modifier.weight(1f),
            readOnly = !free,
            label = { Text(stringResource(R.string.steerseditor_field_emoji), maxLines = 1) },
            singleLine = true,
        )
        OutlinedTextField(
            steer.label,
            { steers.edit { copy(label = it.take(SteerRules.MAX_LABEL)) } },
            Modifier.weight(2.5f),
            readOnly = !free,
            label = { Text(stringResource(R.string.steerseditor_field_name)) },
            singleLine = true,
        )
    }
    OutlinedTextField(
        voice.field.value,
        voice.field::edit,
        Modifier.fillMaxWidth(),
        readOnly = !free || voice.active,
        label = { Text(stringResource(R.string.steerseditor_field_prompt)) },
        minLines = 3,
        maxLines = 8,
    )
    DictationBar(dictations, voice, enabled = free)
    Column {
        Line(stringResource(R.string.steerseditor_field_show_in), Palette.Muted)
        Guard(stringResource(R.string.steerseditor_placement_bar), steer.inSteerBar, inherited = false, free) {
            steers.edit { copy(inSteerBar = it) }
        }
        Guard(stringResource(R.string.steerseditor_placement_issues), steer.onIssues, inherited = false, free) {
            steers.edit { copy(onIssues = it) }
        }
        if (!steer.inSteerBar && !steer.onIssues)
            StatusLine(stringResource(R.string.native_ios_steers_placement_required), Palette.Red)
    }
    SaveProblem(steers)
    WideButton(
        stringResource(if (free) R.string.common_save else R.string.steerseditor_saving),
        free && SteerRules.valid(steer) && !voice.active,
        onClick = steers::saveDraft,
    )
    WideButton(stringResource(R.string.common_cancel), free, Palette.Muted) {
        voice.cancel()
        steers.discard()
    }
}

@Composable
private fun SaveProblem(steers: ServerSteers) {
    steers.saveProblem?.let { StatusLine(problemText(it), Palette.Red) }
}
