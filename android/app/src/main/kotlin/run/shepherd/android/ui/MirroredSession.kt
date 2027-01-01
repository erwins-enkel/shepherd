package run.shepherd.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.server.MachineHerd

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
