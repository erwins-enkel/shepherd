package run.shepherd.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.server.Servers

/** Signed out: the form or the scanner. Signed in: the sessions, with the settings behind them. */
@Composable
fun RootScreen(servers: Servers, connect: ConnectViewModel, herd: HerdViewModel, settings: SettingsViewModel) {
    val known by servers.state.collectAsStateWithLifecycle()
    val form by connect.state.collectAsStateWithLifecycle()
    val settingsState by settings.state.collectAsStateWithLifecycle()
    val connection = known.connections.firstOrNull()
    when {
        !known.restored -> Surface(Modifier.fillMaxSize()) {}
        connection != null -> {
            var inSettings by rememberSaveable(connection.profile.id.toString()) { mutableStateOf(false) }
            if (inSettings) {
                BackHandler { inSettings = false }
                SettingsScreen(connection, settingsState, { inSettings = false }) { settings.signOut(connection) }
            } else HerdScreen(connection, herd) { inSettings = true }
            // A link was opened although the app is signed in.
            form.problem?.let { problem ->
                AlertDialog(
                    onDismissRequest = connect::dismissProblem,
                    text = { Text(messageText(message(problem))) },
                    confirmButton = {
                        TextButton(connect::dismissProblem) { Text(stringResource(R.string.common_close)) }
                    },
                )
            }
        }
        form.scanning -> ScanScreen(onCode = connect::openLink, onCancel = connect::closeScanner)
        else -> ConnectScreen(form, known.notice, connect)
    }
}
