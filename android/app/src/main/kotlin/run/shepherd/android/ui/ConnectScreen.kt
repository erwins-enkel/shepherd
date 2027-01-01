package run.shepherd.android.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import run.shepherd.android.R

/** Signs in to a server: scan the QR code, or enter address and password. [onBack] leads back to the connected ones. */
@Composable
fun ConnectScreen(
    state: ConnectUiState,
    model: ConnectViewModel,
    notices: @Composable () -> Unit,
    onBack: (() -> Unit)? = null,
    saved: @Composable () -> Unit = {},
) {
    val focus = LocalFocusManager.current
    val submit = {
        focus.clearFocus()
        model.signIn()
    }
    Page(stringResource(if (onBack == null) R.string.native_welcome_title else R.string.native_toolbar_add_server)) {
        onBack?.let { back -> TextButton(back) { Text(stringResource(R.string.settings_back_aria)) } }
        notices()
        WideButton(stringResource(R.string.native_pairing_connect), enabled = !state.busy) {
            focus.clearFocus()
            model.openScanner()
        }
        Text(stringResource(R.string.native_welcome_remote_body), color = Palette.Muted)
        OutlinedTextField(
            value = state.address,
            onValueChange = model::editAddress,
            modifier = Modifier.fillMaxWidth(),
            enabled = !state.busy,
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
                    imeAction = ImeAction.Next,
                ),
        )
        OutlinedTextField(
            value = state.password,
            onValueChange = model::editPassword,
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Password },
            enabled = !state.busy,
            label = { Text(stringResource(R.string.login_password_label)) },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions =
                KeyboardOptions(
                    capitalization = KeyboardCapitalization.None,
                    autoCorrectEnabled = false,
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Go,
                ),
            keyboardActions = KeyboardActions(onGo = { submit() }),
        )
        WideButton(
            stringResource(R.string.login_submit),
            enabled = !state.busy && state.password.isNotEmpty(),
            onClick = submit,
        )
        if (state.busy) StatusLine(stringResource(R.string.native_ios_connecting), Palette.Muted)
        state.problem?.let { StatusLine(messageText(message(it)), Palette.Red) }
        saved()
    }
}
