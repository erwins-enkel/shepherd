package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import run.shepherd.android.R
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerState

@Composable
fun ConnectScreen(model: ConnectViewModel = viewModel()) {
    val state by model.state.collectAsStateWithLifecycle()
    ConnectContent(state, onAddressChange = model::editAddress, onConnect = model::connect)
}

@Composable
private fun ConnectContent(state: ConnectUiState, onAddressChange: (String) -> Unit, onConnect: () -> Unit) {
    val focus = LocalFocusManager.current
    val submit = {
        focus.clearFocus()
        onConnect()
    }
    Surface(Modifier.fillMaxSize()) {
        Column(
            Modifier.safeDrawingPadding().verticalScroll(rememberScrollState()).padding(20.dp).widthIn(max = 560.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                stringResource(R.string.native_welcome_title),
                Modifier.semantics { heading() },
                color = Palette.Bright,
                style = MaterialTheme.typography.headlineSmall,
            )
            Text(stringResource(R.string.native_welcome_remote_body), color = Palette.Muted)
            OutlinedTextField(
                value = state.address,
                onValueChange = onAddressChange,
                modifier = Modifier.fillMaxWidth(),
                label = { Text(stringResource(R.string.native_welcome_remote_url_label)) },
                placeholder = { Text(stringResource(R.string.native_welcome_remote_url_placeholder)) },
                textStyle = MaterialTheme.typography.bodyLarge.copy(fontFamily = FontFamily.Monospace),
                singleLine = true,
                isError = state.addressError != null,
                supportingText = state.addressError?.let { { Text(stringResource(addressErrorText(it))) } },
                keyboardOptions =
                    KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Uri,
                        imeAction = ImeAction.Go,
                    ),
                keyboardActions = KeyboardActions(onGo = { submit() }),
            )
            OutlinedButton(
                onClick = submit,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                enabled = state.server != ServerState.Checking,
                shape = MaterialTheme.shapes.small,
                colors = ButtonDefaults.outlinedButtonColors(contentColor = Palette.Amber),
            ) {
                Text(stringResource(R.string.native_welcome_connect))
            }
            state.server?.let { ServerStatus(it) }
        }
    }
}

@Composable
private fun ServerStatus(server: ServerState) {
    Column(Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
        when (server) {
            ServerState.Checking -> StatusLine(stringResource(R.string.native_ios_connecting), Palette.Muted)
            is ServerState.Reachable -> {
                StatusLine(stringResource(R.string.native_ios_server_connected), Palette.Green)
                Text(
                    "${stringResource(R.string.settings_about_version)} ${server.version}",
                    fontFamily = FontFamily.Monospace,
                )
            }
            is ServerState.Failed -> StatusLine(problemText(server.problem), Palette.Red)
        }
    }
}

@Composable
private fun StatusLine(text: String, color: Color) = Text(text, color = color, style = MaterialTheme.typography.titleMedium)

@StringRes
private fun addressErrorText(error: AddressError): Int =
    when (error) {
        AddressError.Empty -> R.string.native_url_error_empty
        AddressError.Malformed -> R.string.native_url_error_malformed
        AddressError.Insecure -> R.string.native_url_error_insecure
    }

@Composable
private fun problemText(problem: ServerProblem): String =
    when (problem) {
        ServerProblem.Unreachable -> stringResource(R.string.native_error_offline)
        ServerProblem.NotShepherd -> stringResource(R.string.settings_machines_hint_not_shepherd)
        is ServerProblem.ServerFailure ->
            stringResource(R.string.native_error_server_failure_generic, problem.status.toString())
    }
