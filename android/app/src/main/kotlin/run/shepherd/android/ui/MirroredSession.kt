package run.shepherd.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.server.MachineHerd

/** What can't be done here to a session of a connected machine, and where it can (`IOSRemoteSessionDetailView.swift`). */
@Composable
fun MirroredMenu(machine: MachineHerd) {
    var open by rememberSaveable { mutableStateOf(false) }
    val label = stringResource(R.string.cardmenu_label)
    Box {
        TextButton({ open = true }) {
            Text("⋯", Modifier.semantics { contentDescription = label }, style = MaterialTheme.typography.headlineMedium)
        }
        DropdownMenu(open, { open = false }, Modifier.width(300.dp), containerColor = Palette.Panel) {
            for (action in listOf(R.string.cardmenu_stop, R.string.cardmenu_decommission, R.string.gitrail_merge, R.string.android_remote_plan_decision))
                DropdownMenuItem({ Text(stringResource(action)) }, {}, enabled = false)
            HorizontalDivider(color = Palette.Line)
            Column(Modifier.padding(12.dp)) {
                Line(stringResource(R.string.android_remote_actions_body, machine.host.name), Palette.Muted, small = true)
            }
        }
    }
}

/** Where the session runs, and how much what is shown can be trusted. */
@Composable
fun MachineLine(machine: MachineHerd) =
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
        val name = machine.host.name
        Line(stringResource(R.string.remote_runs_on, name), Palette.Muted, small = true)
        if (machine.disconnected) {
            val since = asOf(LocalContext.current, machine.connection.since)
            StatusLine(stringResource(R.string.remote_disconnected_line, since), Palette.Red)
            Line(stringResource(R.string.android_remote_sending_off, name), Palette.Muted, small = true)
        } else if (machine.unread.isNotEmpty()) StatusLine(stringResource(R.string.native_mac_remote_stale, name), Palette.Amber)
    }
