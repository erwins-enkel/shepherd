package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexSpeed
import run.shepherd.android.api.models.CodexSpeedObservation
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.Words
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.speed.CodexSpeedControl
import run.shepherd.android.speed.CodexSpeedRules
import run.shepherd.android.speed.SpeedChoices

/** How fast Codex really runs. A tap shows the saved choice and lets it be changed. */
@Composable
fun CodexSpeedStrip(connection: ServerConnection, session: Session, live: CodexSpeedObservation?, current: Boolean) {
    if (!CodexSpeedRules.isShown(session)) return
    var open by rememberSaveable { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth()
            .clickable(onClickLabel = stringResource(R.string.codex_speed_session_label), role = Role.Button) { open = true }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text(CodexSpeedRules.summary(session, live)),
            Modifier.weight(1f),
            color = Palette.Muted,
            style = MaterialTheme.typography.bodySmall,
        )
        Text("›", color = Palette.Muted)
    }
    if (open) CodexSpeedSheet(connection, session, live, current) { open = false }
}

@Composable
private fun CodexSpeedSheet(
    connection: ServerConnection,
    session: Session,
    live: CodexSpeedObservation?,
    current: Boolean,
    onDismiss: () -> Unit,
) {
    val configured = session.codexSpeed ?: CodexSpeed.codex
    // It belongs to this sheet, which stays open while something is being saved.
    val control = remember(connection, session.id) { CodexSpeedControl(session.id, configured, connection.speeds) }
    val scope = rememberCoroutineScope()
    val machine = session.host
    LaunchedEffect(control, configured) { control.sync(configured) }
    // A server doesn't pass these on for its machines.
    LaunchedEffect(control, session.model, session.providerSessionId) { if (machine == null) control.load() }
    HeldSheet(control.busy, onDismiss) {
        Title(stringResource(R.string.codex_speed_session_label))
        Line(text(CodexSpeedRules.summary(session, live)))
        val launched = text(CodexSpeedRules.choice(session.codexSpeedLaunch?.applied))
        Line("${stringResource(R.string.codex_speed_at_launch)}: $launched", Palette.Muted, small = true)
        SpeedFields(
            control,
            listOf(CodexSpeed.codex, CodexSpeed.standard, CodexSpeed.fast),
            enabled = current,
            machine,
            CodexSpeedRules.notes(session, control.value, control.options),
        ) {
            scope.launch { control.select(it) }
        }
    }
}

/** The speed every new Codex task on this server starts with. */
@Composable
fun DefaultSpeedSection(control: CodexSpeedControl, onPick: (CodexSpeed) -> Unit) {
    Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Title(stringResource(R.string.codex_speed_default_label))
        SpeedFields(control, listOf(CodexSpeed.codex, CodexSpeed.fast), onPick = onPick)
    }
}

/** What can be chosen, or why it can't, and what it costs. Nothing can be chosen for a session on a [machine]. */
@Composable
private fun SpeedFields(
    control: CodexSpeedControl,
    speeds: List<CodexSpeed>,
    enabled: Boolean = true,
    machine: SessionHost? = null,
    notes: List<Words> = emptyList(),
    onPick: (CodexSpeed) -> Unit,
) {
    val open = rememberLinkOpener()
    if (machine == null && control.choices != SpeedChoices.OperatorOnly)
        for (speed in speeds)
            Choice(
                text(CodexSpeedRules.choice(speed)),
                null,
                speed == control.value,
                enabled = enabled && !control.busy && control.isEnabled(speed),
            ) {
                onPick(speed)
            }
    else Line("${stringResource(R.string.android_speed_saved)}: ${text(CodexSpeedRules.choice(control.value))}")
    if (machine != null) Line(stringResource(R.string.android_remote_actions_body, machine.name), Palette.Muted, small = true)
    else control.note?.let { Line(text(it), Palette.Muted, small = true) }
    for (note in notes) Line(text(note), Palette.Amber, small = true)
    control.failure?.let { StatusLine(text(it), Palette.Red) }
    Line(stringResource(R.string.codex_speed_cost), Palette.Muted, small = true)
    WideButton(stringResource(R.string.codex_speed_pricing), color = Palette.Muted) { open(PRICING) }
    WideButton(stringResource(R.string.codex_speed_api_pricing), color = Palette.Muted) { open(API_PRICING) }
}

private const val PRICING = "https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex"
private const val API_PRICING = "https://developers.openai.com/api/docs/guides/fast-mode"
