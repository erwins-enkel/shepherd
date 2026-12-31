package run.shepherd.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerState

/** The server this phone is signed in to, and the way out. */
@Composable
fun SettingsScreen(connection: ServerConnection, state: SettingsUiState, onBack: () -> Unit, onSignOut: () -> Unit) {
    val server by connection.state.collectAsStateWithLifecycle()
    // What was found out at the start may be hours old.
    LaunchedEffect(connection) { connection.check() }
    Page(connection.profile.name) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        when (val now = server) {
            ServerState.Checking -> StatusLine(stringResource(R.string.native_ios_connecting), Palette.Muted)
            is ServerState.Reachable -> StatusLine(stringResource(R.string.native_ios_server_connected), Palette.Green)
            is ServerState.Failed -> {
                StatusLine(messageText(message(now.problem)), Palette.Red)
                WideButton(stringResource(R.string.common_retry), enabled = !state.signingOut) { connection.check() }
            }
            ServerState.SignInExpired -> StatusLine(stringResource(R.string.android_signin_expired), Palette.Red)
        }
        Detail(stringResource(R.string.native_welcome_remote_url_label), connection.profile.address)
        (server as? ServerState.Reachable)?.let {
            Detail(stringResource(R.string.settings_about_version), it.version)
        }
        appVersion()?.let { Detail(stringResource(R.string.android_app_version), it) }
        NotificationsSection(connection.push)
        WideButton(
            stringResource(R.string.settings_logout_button),
            enabled = !state.signingOut,
            color = Palette.Red,
            onClick = onSignOut,
        )
        state.problem?.let { StatusLine(messageText(message(it)), Palette.Red) }
    }
}

/** With the commit it was built from, when the Play workflow built it. */
@Composable
private fun appVersion(): String? {
    val context = LocalContext.current
    return remember(context) { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
}

@Composable
private fun Detail(label: String, value: String) =
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(label, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
        Text(value, fontFamily = FontFamily.Monospace)
    }
