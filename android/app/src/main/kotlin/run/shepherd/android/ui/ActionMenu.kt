package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.Feedback
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.actions.Switch

@StringRes
fun actionLabel(action: SessionAction, isReady: Boolean, isShelved: Boolean = false): Int =
    when (action) {
        SessionAction.Stop -> R.string.cardmenu_stop
        SessionAction.Resume -> R.string.cardmenu_resume
        SessionAction.Rename -> R.string.cardmenu_rename
        SessionAction.Amend -> R.string.cardmenu_amend
        SessionAction.Ready -> if (isReady) R.string.native_ios_actions_not_ready else R.string.native_ios_actions_ready
        SessionAction.Shelve -> if (isShelved) R.string.cardmenu_unshelve else R.string.cardmenu_shelve
        SessionAction.Recap -> R.string.recap_regenerate
        SessionAction.Relaunch -> R.string.cardmenu_relaunch
        SessionAction.ContinueWith -> R.string.cardmenu_replace_with
        SessionAction.RelaunchTrusted -> R.string.cardmenu_relaunch_trusted
        SessionAction.End -> R.string.cardmenu_decommission
    }

/** Everything the operator can do to the session on the screen. */
@Composable
fun ActionMenu(actions: SessionActions, situation: ActionSituation, open: Boolean, onOpen: (Boolean) -> Unit) {
    val offered = ActionRules.offered(situation)
    if (offered.isEmpty()) return
    val label = stringResource(R.string.cardmenu_label)
    Box {
        TextButton({ onOpen(true) }) {
            Text("⋯", Modifier.semantics { contentDescription = label }, style = MaterialTheme.typography.headlineMedium)
        }
        DropdownMenu(open, { onOpen(false) }, Modifier.width(300.dp), containerColor = Palette.Panel) {
            LaunchedEffect(actions) { actions.loadRepo() }
            ActionOutcome(actions, Modifier.padding(horizontal = 12.dp, vertical = 4.dp))
            for (action in offered - SessionAction.End)
                Item(action, situation.session.readyToMerge, situation.session.shelved == true, !actions.busy) {
                    onOpen(false)
                    actions.choose(action)
                }
            Automation(actions)
            HorizontalDivider(color = Palette.Line)
            HoldButton(
                stringResource(actionLabel(SessionAction.End, false)),
                stringResource(R.string.android_end_hold_hint),
                enabled = !actions.busy,
                onTap = {
                    onOpen(false)
                    actions.choose(SessionAction.End)
                },
                onHold = {
                    onOpen(false)
                    actions.end.held()
                },
            )
        }
    }
}

@Composable
private fun Item(action: SessionAction, isReady: Boolean, isShelved: Boolean, enabled: Boolean, onClick: () -> Unit) =
    DropdownMenuItem(
        text = {
            Text(
                stringResource(actionLabel(action, isReady, isShelved)),
                color = if (action == SessionAction.End) Palette.Red else Palette.Ink,
            )
        },
        onClick = onClick,
        enabled = enabled,
    )

@Composable
private fun Automation(actions: SessionActions) {
    val autopilot = actions.autopilot
    val autoMerge = actions.autoMerge
    if (autopilot == null && autoMerge == null) return
    HorizontalDivider(color = Palette.Line)
    Column(Modifier.padding(horizontal = 12.dp)) {
        autopilot?.let {
            Toggle(R.string.automation_session_autopilot_title, it, actions.busy, actions::setAutopilot)
        }
        autoMerge?.let {
            Toggle(R.string.automation_automerge_name, it, actions.busy, actions::setAutoMerge)
            Line(stringResource(R.string.android_automerge_needs_autopilot), Palette.Muted, small = true)
        }
    }
}

@Composable
private fun Toggle(@StringRes label: Int, switch: Switch, busy: Boolean, onPick: (Boolean) -> Unit) {
    val name = stringResource(label)
    if (!switch.untold) return Guard(name, switch.on, switch.inherited, enabled = !busy && switch.on != null, onPick)
    // A switch would show a position nobody knows.
    Text(name, color = Palette.Ink)
    Line(stringResource(R.string.native_compose_repo_default_unknown), Palette.Muted, small = true)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((on, text) in listOf(true to R.string.native_repo_on, false to R.string.native_repo_off)) {
            val choice = stringResource(text)
            Pick(choice, false, "$name: $choice", !busy) { onPick(on) }
        }
    }
}

/** The quick actions of a card after a long press. */
@Composable
fun QuickMenu(row: HerdRow, open: Boolean, onDismiss: () -> Unit, onRepo: (() -> Unit)?, onAction: (SessionAction) -> Unit) =
    DropdownMenu(open, onDismiss, containerColor = Palette.Panel) {
        for (action in row.actions)
            Item(action, row.card.readyToMerge, row.card.shelved, enabled = true) {
                onDismiss()
                onAction(action)
            }
        if (onRepo != null)
            DropdownMenuItem(
                text = { Text(stringResource(R.string.reposettings_menu_open), color = Palette.Ink) },
                onClick = {
                    onDismiss()
                    onRepo()
                },
            )
    }

/** The quick actions of a card behind it. Only the menu has Shelve: one more doesn't fit beside them. */
@Composable
fun SwipeActions(row: HerdRow, onAction: (SessionAction) -> Unit) {
    val density = LocalDensity.current
    // They have to fit beside each other; at a larger font the long press offers them in full size.
    CompositionLocalProvider(LocalDensity provides Density(density.density, density.fontScale.coerceAtMost(1f))) {
        Row(Modifier.padding(start = 6.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            for (action in row.actions - SessionAction.Shelve) {
                val tint = if (action == SessionAction.End) Palette.Red else Palette.Amber
                Box(
                    Modifier.fillMaxHeight()
                        .widthIn(min = 72.dp, max = 96.dp)
                        .background(tint.copy(alpha = 0.18f), MaterialTheme.shapes.small)
                        .clickable { onAction(action) }
                        .padding(horizontal = 3.dp, vertical = 6.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        stringResource(actionLabel(action, row.card.readyToMerge)),
                        color = tint,
                        textAlign = TextAlign.Center,
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
        }
    }
}

/** That an action runs, and what became of the last one. */
@Composable
fun ActionOutcome(actions: SessionActions, modifier: Modifier = Modifier, alert: Color = Palette.Amber) {
    val feedback = actions.feedback
    if (!actions.busy && feedback == null) return
    Column(modifier.fillMaxWidth()) {
        if (actions.busy) {
            val loading = stringResource(R.string.settings_loading)
            LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = loading }, trackColor = Palette.Line)
        }
        if (feedback != null) FeedbackLine(feedback, actions::dismissFeedback, alert)
    }
}

/** A success goes by itself; anything else stays until it is closed. */
@Composable
fun FeedbackLine(feedback: Feedback, onDismiss: () -> Unit, alert: Color = Palette.Amber) {
    if (feedback.tone == Feedback.Tone.Done)
        LaunchedEffect(feedback) {
            delay(SUCCESS_MS)
            onDismiss()
        }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) {
            StatusLine(
                text(feedback.text),
                when (feedback.tone) {
                    Feedback.Tone.Done -> Palette.Green
                    Feedback.Tone.Warning -> alert
                    Feedback.Tone.Failed -> Palette.Red
                },
            )
        }
        if (feedback.tone != Feedback.Tone.Done) TextButton(onDismiss) { Text(stringResource(R.string.common_close)) }
    }
}

private const val SUCCESS_MS = 6_000L
