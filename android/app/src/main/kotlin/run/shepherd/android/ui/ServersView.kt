package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.MergedHerd
import run.shepherd.android.server.MachineHerd
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerProfile
import run.shepherd.android.server.ServerState
import run.shepherd.android.server.ServersState

/** Every known server with what can be done about it (`IOSServerRuntimeView.swift`). */
@Composable
fun ServersView(known: ServersState, model: SettingsViewModel, onSignIn: (String) -> Unit) {
    val problems by model.problems.collectAsStateWithLifecycle()
    val sources =
        known.connections.map { connection ->
            key(connection) {
                val feed by connection.feed.state.collectAsStateWithLifecycle()
                val identity by connection.identity.state.collectAsStateWithLifecycle()
                HerdSource(connection.profile.id, connection.profile.name, identity?.instance, feed)
            }
        }
    val merged = MergedHerd(sources, now = 0)
    for (profile in known.profiles)
        key(profile.id) {
            val connection = known.connection(profile.id)
            val removing = profile.id in known.removing
            Card {
                Title(profile.name)
                when {
                    removing -> StatusLine(stringResource(R.string.android_server_removing), Palette.Muted)
                    connection != null -> ConnectionStatus(connection)
                    known.signedIn(profile.id) != null ->
                        StatusLine(stringResource(R.string.native_ios_server_disconnected), Palette.Muted)
                    profile.id in known.unreadable -> StatusLine(stringResource(R.string.android_signin_unreadable), Palette.Red)
                    else -> StatusLine(stringResource(R.string.android_signin_expired), Palette.Red)
                }
                Detail(stringResource(R.string.native_welcome_remote_url_label), profile.address)
                if (connection != null) {
                    sources.firstOrNull { it.server == profile.id }?.let { Machines(it, merged) { onSignIn("") } }
                    UsageSection(connection.usage)
                    LatencySection(connection.latency)
                    UpdatesSection(connection)
                    NotificationsSection(connection)
                }
                problems[profile.id]?.let { StatusLine(messageText(message(it)), Palette.Red) }
                if (!removing)
                    when {
                        connection != null ->
                            WideButton(stringResource(R.string.native_ios_server_disconnect), color = Palette.Muted) { model.disconnect(profile.id) }
                        known.signedIn(profile.id) != null ->
                            WideButton(stringResource(R.string.native_welcome_saved_connect)) { model.connect(profile.id) }
                        else -> WideButton(stringResource(R.string.android_server_signin_again)) { onSignIn(profile.address) }
                    }
                Rename(profile, enabled = !removing) { model.rename(profile.id, it) }
                Remove(profile, enabled = !removing) { model.remove(profile.id) }
            }
        }
}

@Composable
private fun ConnectionStatus(connection: ServerConnection) {
    val server by connection.state.collectAsStateWithLifecycle()
    // What was found out at the start may be hours old.
    LaunchedEffect(connection) { connection.check() }
    when (val now = server) {
        ServerState.Checking -> StatusLine(stringResource(R.string.native_ios_connecting), Palette.Muted)
        is ServerState.Reachable -> {
            StatusLine(stringResource(R.string.native_ios_server_connected), Palette.Green)
            Detail(stringResource(R.string.settings_about_version), now.version)
        }
        is ServerState.Failed -> {
            StatusLine(messageText(message(now.problem)), Palette.Red)
            WideButton(stringResource(R.string.common_retry)) { connection.check() }
        }
        ServerState.SignInExpired -> StatusLine(stringResource(R.string.android_signin_expired), Palette.Red)
    }
}

/** The machines whose sessions this server passes on, and whether they show. */
@Composable
private fun Machines(source: HerdSource, merged: MergedHerd, onAdd: () -> Unit) {
    val machines = source.feed.machines.values
    if (machines.isEmpty()) return
    Line(stringResource(R.string.herd_machines_label), Palette.Muted, small = true)
    for (machine in machines) key(machine.host.instanceId) { Machine(machine, direct = merged.hides(machine), onAdd) }
}

@Composable
private fun Machine(machine: MachineHerd, direct: Boolean, onAdd: () -> Unit) =
    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp), Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Line(machine.host.name)
            val state = stringResource(if (machine.disconnected) R.string.remote_state_disconnected else R.string.remote_state_connected)
            val shown = stringResource(if (direct) R.string.native_ios_server_mirror_direct else R.string.native_ios_server_mirror_only)
            Line("$state · $shown", Palette.Muted, small = true)
        }
        if (!direct) {
            val add = stringResource(R.string.native_ios_server_mirror_add_aria, machine.host.name)
            TextButton(onAdd) { Text(stringResource(R.string.native_ios_server_mirror_add), Modifier.semantics { contentDescription = add }) }
        }
    }

@Composable
private fun Rename(profile: ServerProfile, enabled: Boolean, onRename: (String) -> Unit) {
    var name by rememberSaveable { mutableStateOf<String?>(null) }
    WideButton(stringResource(R.string.settings_machines_rename), enabled, Palette.Muted) { name = profile.name }
    val typed = name ?: return
    val done = {
        name = null
        onRename(typed)
    }
    AlertDialog(
        onDismissRequest = { name = null },
        title = { Text(stringResource(R.string.settings_machines_rename)) },
        text = {
            OutlinedTextField(
                typed,
                { name = it },
                Modifier.fillMaxWidth(),
                label = { Text(stringResource(R.string.native_welcome_remote_name_label)) },
                // What it is called without a name.
                placeholder = { Text(ServerProfile.hostName(profile.baseUrl)) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions { done() },
            )
        },
        confirmButton = { TextButton(done) { Text(stringResource(R.string.common_save)) } },
        dismissButton = { TextButton({ name = null }) { Text(stringResource(R.string.common_cancel)) } },
    )
}

@Composable
private fun Remove(profile: ServerProfile, enabled: Boolean, onRemove: () -> Unit) {
    var asking by rememberSaveable { mutableStateOf(false) }
    WideButton(stringResource(R.string.native_welcome_saved_remove), enabled, Palette.Red) { asking = true }
    if (asking)
        Confirmation(
            stringResource(R.string.native_welcome_saved_remove_confirm_title, profile.name),
            stringResource(R.string.android_server_remove_body),
            stringResource(R.string.native_welcome_saved_remove_confirm_action),
            { asking = false },
            onRemove,
        )
}
