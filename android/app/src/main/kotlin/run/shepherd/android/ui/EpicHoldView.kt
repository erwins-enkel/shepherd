package run.shepherd.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.epics.EpicAutoFix
import run.shepherd.android.epics.EpicControl
import run.shepherd.android.epics.EpicHalt
import run.shepherd.android.epics.EpicHold
import run.shepherd.android.epics.Takeover
import run.shepherd.android.epics.label
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.server.EpicServer

/** Why an epic doesn't get on and what can be done about it (`IOSEpicHoldLine`). [detailed] names the cause in full. */
@Composable
fun HoldCard(
    hold: EpicHold,
    detailed: Boolean,
    enabled: Boolean,
    canApprove: Boolean,
    onAction: (EpicHold.Action) -> Unit,
    onOpenSession: (String) -> Unit,
) {
    var asking by remember(hold) { mutableStateOf<EpicHold.Action?>(null) }
    val color = if (hold.tone == EpicHold.Tone.Wait) Palette.Amber else Palette.Red
    Card(color) {
        Line("${stringResource(hold.scope.label)} · ${text(hold.what)}", color)
        Line(text(if (detailed) hold.detail else hold.text), small = true)
        if (hold.actions.isNotEmpty())
            FlowRow {
                for (action in hold.actions) {
                    val usable = action is EpicHold.Action.OpenSession || (enabled && (action != EpicHold.Action.Approve || canApprove))
                    TextButton(
                        {
                            when (action) {
                                is EpicHold.Action.OpenSession -> onOpenSession(action.id)
                                is EpicHold.Action.ReleaseClaim,
                                EpicHold.Action.OverrideBootstrap -> asking = action
                                else -> onAction(action)
                            }
                        },
                        enabled = usable,
                    ) {
                        Text(stringResource(label(action)))
                    }
                }
            }
    }
    when (val action = asking) {
        is EpicHold.Action.ReleaseClaim ->
            Confirmation(
                stringResource(R.string.epic_rowhold_claim_confirm, action.issue.toString()),
                stringResource(R.string.epic_hold_epic_claim_orphaned, action.issue.toString()),
                stringResource(R.string.epic_rowhold_claim_release),
                { asking = null },
            ) {
                onAction(action)
            }
        EpicHold.Action.OverrideBootstrap ->
            Confirmation(
                stringResource(R.string.automation_bootstrap_override),
                stringResource(R.string.automation_bootstrap_override_warn),
                stringResource(R.string.automation_bootstrap_override_confirm),
                { asking = null },
            ) {
                onAction(action)
            }
        else -> Unit
    }
}

/** Another epic leads: nothing was sent yet. */
@Composable
fun TakeoverQuestion(parent: Long, takeover: Takeover, control: EpicControl) {
    val leader = takeover.leader.toString()
    AlertDialog(
        onDismissRequest = control::cancelTakeover,
        title = { Text(stringResource(R.string.epic_supersede_title, parent.toString())) },
        text = { Text(stringResource(R.string.native_ios_epic_supersede_message, leader)) },
        confirmButton = {
            Column {
                TextButton({ control.supersede(EpicServer.Supersede.Requeue) }) {
                    Text(stringResource(R.string.epic_supersede_requeue, leader))
                }
                TextButton({ control.supersede(EpicServer.Supersede.Drop) }) {
                    Text(stringResource(R.string.epic_supersede_now), color = Palette.Red)
                }
                TextButton(control::cancelTakeover) { Text(stringResource(R.string.common_cancel)) }
            }
        },
    )
}

/** What keeps the epic from starting on its own, and the ways out the server offers (`IOSEpicAutoFixCard`). */
@Composable
fun AutoFixCard(control: EpicControl, halt: EpicHalt?, enabled: Boolean) {
    val blockers = control.blockers
    val applied = control.applied
    val causes = blockers?.causes.orEmpty()
    if (blockers == null) {
        // The drain's own reason has to do until the server was asked, or if that failed.
        if (halt == null) return
        Card(Palette.Red) {
            EpicAutoFix.short(halt, null)?.let { Line(text(it)) }
            if (control.blockersFailed) {
                Line(stringResource(R.string.native_ios_epic_load_failed), Palette.Red, small = true)
                TextButton(control::readBlockers) { Text(stringResource(R.string.common_retry)) }
            }
        }
        return
    }
    if (causes.isEmpty() && applied == null) return
    Card(if (causes.isEmpty()) Palette.Green else Palette.Red) {
        if (applied != null) {
            StatusLine(text(applied.effect), Palette.Green)
            if (applied.previous != null)
                TextButton(control::undoFix, enabled = enabled) { Text(stringResource(R.string.epic_autofix_undo)) }
        }
        if (causes.isNotEmpty()) Ways(control, enabled)
    }
}

@Composable
private fun Ways(control: EpicControl, enabled: Boolean) {
    val blockers = control.blockers ?: return
    val repo = HerdPartition.repoName(control.key.repo)
    var asking by remember { mutableStateOf(false) }
    Title(stringResource(R.string.epic_autofix_head_none))
    for (cause in blockers.causes.map(EpicAutoFix::cause)) {
        Line("${text(cause.scope)} · ${text(cause.text)}", small = true)
        cause.help?.let { Line(text(it), Palette.Muted, small = true) }
    }
    val selected = EpicAutoFix.selected(blockers, control.picked)
    if (blockers.options.isNotEmpty()) Title(stringResource(R.string.epic_autofix_legend))
    Column(Modifier.selectableGroup()) {
        for (way in blockers.options.map { EpicAutoFix.option(it, blockers, repo) }) {
            val title = "${text(way.title)} · ${text(way.place)}"
            if (way.enabled) Choice(title, null, way.id == selected?.id) { control.picked = way.id } else Line(title, Palette.Muted)
            for (line in listOfNotNull(way.body, way.change, way.disabledWhy)) Line(text(line), Palette.Muted, small = true)
            way.risk?.let { Line(text(it), Palette.Red, small = true) }
            for (check in way.checks)
                Line("${if (check.ok) "✓" else "✗"} ${text(check.text)}", if (check.ok) Palette.Green else Palette.Red, small = true)
        }
    }
    if (selected == null) return
    WideButton(stringResource(R.string.epic_autofix_apply), enabled) { asking = true }
    if (asking) {
        val way = EpicAutoFix.option(selected, blockers, repo)
        Confirmation(
            text(way.title),
            listOfNotNull(EpicAutoFix.effect(selected.changes, repo), way.risk).map { text(it) }.joinToString("\n\n"),
            stringResource(R.string.epic_autofix_apply),
            { asking = false },
            control::fix,
        )
    }
}
