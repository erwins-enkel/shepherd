package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.RepoSecret
import run.shepherd.android.repo.RepoSecrets

/** The secrets the repository's agents get. Values are typed here and never shown. */
@Composable
fun RepoSecretsView(secrets: RepoSecrets, autonomous: Boolean) {
    var deleting by rememberSaveable { mutableStateOf<String?>(null) }
    val list = secrets.list
    Title(stringResource(R.string.automation_secrets_name))
    Line(stringResource(R.string.automation_secrets_desc), Palette.Muted, small = true)
    if (secrets.loadFailed) {
        StatusLine(stringResource(R.string.automation_secrets_load_failed), Palette.Red)
        WideButton(stringResource(R.string.common_retry), enabled = !secrets.busy, onClick = secrets::load)
    } else if (list == null) Loading()
    val open = !secrets.busy && !secrets.loadFailed
    if (list != null) {
        if (list.isEmpty() && !secrets.loadFailed) Line(stringResource(R.string.automation_secrets_empty), Palette.Muted)
        for (secret in list) SecretRow(secret, secrets, open) { deleting = secret.name }
        Line(stringResource(R.string.automation_secrets_add_label))
        PlainField(
            secrets.name,
            stringResource(R.string.automation_secrets_name_label),
            stringResource(R.string.automation_secrets_name_placeholder),
            open,
            secrets::typeName,
        )
        SecretField(secrets.value, stringResource(R.string.automation_secrets_value_label), open, secrets::typeValue)
        secrets.error?.let { StatusLine(text(it), Palette.Red) }
        WideButton(stringResource(R.string.automation_secrets_save), enabled = open, onClick = secrets::add)
    }
    secrets.feedback?.let { FeedbackLine(it, secrets::dismissFeedback) }
    Line(stringResource(R.string.automation_secrets_note_apply), Palette.Muted, small = true)
    Line(stringResource(R.string.automation_secrets_note_scope), Palette.Muted, small = true)
    if (autonomous) Line(stringResource(R.string.automation_secrets_egress_hint), Palette.Amber, small = true)
    deleting?.let { name ->
        Confirmation(
            stringResource(R.string.automation_secrets_delete_name, name),
            stringResource(R.string.automation_secrets_delete_confirm, name),
            stringResource(R.string.automation_secrets_delete_yes),
            onClose = { deleting = null },
        ) {
            secrets.delete(name)
        }
    }
}

@Composable
private fun SecretRow(secret: RepoSecret, secrets: RepoSecrets, open: Boolean, onDelete: () -> Unit) =
    Card {
        Title(secret.name, mono = true)
        val injected =
            secret.lastInjectedAt?.let { stringResource(R.string.automation_secrets_injected, age(it.toLong())) }
                ?: stringResource(R.string.automation_secrets_never_injected)
        Line("${stringResource(R.string.automation_secrets_updated, age(secret.updatedAt.toLong()))} · $injected", Palette.Muted, small = true)
        if (secrets.replacing == secret.name)
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                val label = stringResource(R.string.automation_secrets_replace_value, secret.name)
                SecretField(secrets.newValue, label, open, secrets::typeNewValue)
                FlowRow {
                    TextButton(secrets::replace, enabled = open) { Text(stringResource(R.string.automation_secrets_save)) }
                    TextButton(secrets::closeReplace, enabled = !secrets.busy) { Text(stringResource(R.string.common_cancel)) }
                }
            }
        else
            FlowRow {
                val replace = stringResource(R.string.automation_secrets_replace_name, secret.name)
                TextButton({ secrets.openReplace(secret.name) }, enabled = open) {
                    Text(stringResource(R.string.automation_secrets_replace), Modifier.semantics { contentDescription = replace })
                }
                val delete = stringResource(R.string.automation_secrets_delete_name, secret.name)
                TextButton(
                    {
                        secrets.closeReplace()
                        onDelete()
                    },
                    enabled = open,
                ) {
                    Text(stringResource(R.string.automation_secrets_delete), Modifier.semantics { contentDescription = delete }, color = Palette.Red)
                }
            }
    }

/** Masked, and with several lines: a pasted key keeps its line breaks. */
@Composable
private fun SecretField(value: String, label: String, enabled: Boolean, onType: (String) -> Unit) =
    OutlinedTextField(
        value,
        onType,
        Modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text(label) },
        maxLines = 3,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
    )
