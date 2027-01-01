package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.commands.CommandAction
import run.shepherd.android.commands.CommandAvailability
import run.shepherd.android.commands.CommandBar
import run.shepherd.android.commands.CommandPins
import run.shepherd.android.commands.CommandRow
import run.shepherd.android.commands.Fuzzy
import run.shepherd.android.dictation.Dictation
import run.shepherd.android.dictation.Dictation.State
import run.shepherd.android.dictation.Dictations

/** Finds sessions, repositories, views and actions. [onRun] gets what was picked; closing is up to the caller. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CommandBarSheet(
    herd: HerdUiState,
    pins: CommandPins,
    availability: CommandAvailability,
    dictations: Dictations?,
    onRun: (CommandAction) -> Unit,
    onDismiss: () -> Unit,
) {
    var query by rememberSaveable { mutableStateOf("") }
    val voice = remember(dictations) { dictations?.detached({ query }) { query = it } }
    val resources = LocalResources.current
    val bar = remember(resources) { CommandBar { text(it, resources) } }
    val groups =
        remember(bar, query, herd.searchable, herd.repos, availability, pins.keys) {
            bar.groups(query, herd.searchable, herd.repos, availability, pins.keys)
        }
    LaunchedEffect(herd.pinSources) { pins.prune(herd.pinSources) }
    val recording = voice?.active == true
    // What is heard changes the list, so nothing is picked from it meanwhile.
    val run = { row: CommandRow -> if (!recording) onRun(row.action) }
    var said by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(said) {
        if (said == null) return@LaunchedEffect
        delay(3.seconds)
        said = null
    }
    val haptics = LocalHapticFeedback.current
    val pin = { row: CommandRow ->
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        said =
            when (pins.toggle(row.key)) {
                CommandPins.Change.Pinned -> resources.getString(R.string.commandbar_status_pinned, row.title)
                CommandPins.Change.Unpinned -> resources.getString(R.string.commandbar_status_unpinned, row.title)
                CommandPins.Change.Full -> resources.getString(R.string.commandbar_status_pin_limit, CommandPins.MAX.toString())
            }
    }
    ModalBottomSheet(onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Palette.Panel) {
        Column(Modifier.fillMaxHeight().imePadding().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(
                    stringResource(R.string.commandbar_title),
                    Modifier.weight(1f).semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleMedium,
                )
                TextButton(onDismiss) { Text(stringResource(R.string.common_close)) }
            }
            SearchField(query, { query = it }, dictations, voice) { groups.firstOrNull()?.rows?.firstOrNull()?.let(run) }
            if (groups.isEmpty()) Text(stringResource(R.string.commandbar_no_matches), Modifier.padding(vertical = 16.dp), color = Palette.Muted)
            LazyColumn(
                Modifier.weight(1f),
                contentPadding = PaddingValues(bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                for (group in groups) {
                    item("group ${group.kind}") {
                        Text(
                            group.title.uppercase(resources.configuration.locales[0]),
                            Modifier.padding(top = 8.dp).semantics { heading() },
                            color = Palette.Muted,
                            style = MaterialTheme.typography.labelLarge,
                        )
                    }
                    items(group.rows, key = { it.key }) { row ->
                        ResultRow(row, first = row === groups.first().rows.first(), pinned = row.key in pins.keys, enabled = !recording, { run(row) }) { pin(row) }
                    }
                }
            }
            val status = said
            Text(
                status ?: stringResource(R.string.commandbar_foot_longpress_hint),
                // The hint that comes back isn't news.
                (if (status == null) Modifier else Modifier.semantics { liveRegion = LiveRegionMode.Polite }).padding(bottom = 8.dp),
                color = Palette.Muted,
                style = MaterialTheme.typography.bodySmall,
            )
        }
    }
}

/** The keyboard's action key runs the first result. */
@Composable
private fun SearchField(query: String, onQuery: (String) -> Unit, dictations: Dictations?, voice: Dictation?, onGo: () -> Unit) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val start = if (dictations != null && voice != null) rememberVoiceStart(dictations, voice, enabled = true) else null
    // Goes first when the bar closes: nobody is left to read what was said.
    if (voice != null) DisposableEffect(voice) { onDispose { voice.cancel() } }
    // Without dictation the cursor still has to be kept.
    var typed by remember { mutableStateOf(TextFieldValue(query, TextRange(query.length))) }
    OutlinedTextField(
        voice?.field?.value ?: typed,
        {
            typed = it
            if (voice != null) voice.field.edit(it) else onQuery(it.text)
        },
        Modifier.fillMaxWidth().focusRequester(focus),
        readOnly = voice?.active == true,
        placeholder = { Text(stringResource(R.string.android_commandbar_placeholder), color = Palette.Muted, maxLines = 1, overflow = TextOverflow.Ellipsis) },
        trailingIcon =
            if (voice == null || start == null) null
            else ({ Box(Modifier.padding(end = 4.dp)) { MicButton(voice, dictations?.support != null, start.ready, 48.dp) } }),
        singleLine = true,
        keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Go),
        keyboardActions = KeyboardActions(onGo = { onGo() }),
    )
    if (voice == null) return
    if (voice.active) VoicePreview(voice)
    else start?.notice?.let { VoiceNotice(it) }
    if (voice.state == State.Locked) TextButton(voice::cancel) { Text(stringResource(R.string.common_cancel), color = Palette.Red) }
}

/** [first]: the one the keyboard's action key opens. */
@Composable
private fun ResultRow(row: CommandRow, first: Boolean, pinned: Boolean, enabled: Boolean, onRun: () -> Unit, onPin: () -> Unit) {
    val detail = listOf(row.desig, row.repo, row.status).filter { it.isNotEmpty() }
    val spoken = (listOf(row.title) + detail + listOfNotNull(if (pinned) stringResource(R.string.commandbar_pinned_sr) else null)).joinToString(", ")
    val pinName = stringResource(if (pinned) R.string.native_commandbar_unpin_action else R.string.native_commandbar_pin_action)
    val shape = MaterialTheme.shapes.small
    Row(
        Modifier.fillMaxWidth()
            .background(if (first) Palette.Panel2 else Palette.Panel, shape)
            .border(1.dp, if (first) Palette.Amber else Palette.Line, shape)
            .clip(shape)
            .combinedClickable(enabled = enabled, onLongClick = onPin, onClick = onRun)
            .clearAndSetSemantics {
                contentDescription = spoken
                role = Role.Button
                if (enabled)
                    onClick {
                        onRun()
                        true
                    }
                else disabled()
                customActions =
                    listOf(
                        CustomAccessibilityAction(pinName) {
                            onPin()
                            true
                        }
                    )
            }
            .heightIn(min = 48.dp)
            .padding(10.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(glyph(row.action), Modifier.width(20.dp), color = Palette.Muted)
        Column(Modifier.weight(1f)) {
            Text(marked(row.title, row.titleHits), color = Palette.Bright, fontWeight = FontWeight.SemiBold)
            if (detail.isNotEmpty())
                Text(
                    buildAnnotatedString {
                        val parts = listOf(marked(row.desig, row.desigHits), marked(row.repo, row.repoHits), AnnotatedString(row.status)).filter { it.isNotEmpty() }
                        parts.forEachIndexed { index, part ->
                            if (index > 0) append(" · ")
                            append(part)
                        }
                    },
                    color = Palette.Muted,
                    style = MaterialTheme.typography.bodySmall,
                )
        }
        if (pinned) Text("★", color = Palette.Amber)
        if (first) Text("↵", color = Palette.Amber)
    }
}

private fun glyph(action: CommandAction): String =
    when (action) {
        is CommandAction.Open -> "›"
        is CommandAction.PickRepo -> "/"
        is CommandAction.PickLens -> action.lens.glyph
        CommandAction.NewTask -> "+"
        is CommandAction.NextNeedsYou -> "→"
        CommandAction.ManageServers -> "≡"
        is CommandAction.Shelve -> if (action.shelved) "↑" else "↓"
    }

private fun marked(text: String, hits: List<Int>): AnnotatedString =
    if (hits.isEmpty()) AnnotatedString(text)
    else
        buildAnnotatedString {
            Fuzzy.characters(text).forEachIndexed { index, character -> if (index in hits) withStyle(SpanStyle(Palette.Amber)) { append(character) } else append(character) }
        }
