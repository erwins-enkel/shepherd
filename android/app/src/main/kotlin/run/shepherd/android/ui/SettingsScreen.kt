package run.shepherd.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import run.shepherd.android.R
import run.shepherd.android.server.ServersState
import run.shepherd.android.updates.AppUpdate

/** The servers and the app itself. [onAdd] opens the form, for the address of a known server if there is one. */
@Composable
fun SettingsScreen(
    known: ServersState,
    model: SettingsViewModel,
    update: AppUpdate,
    notices: @Composable () -> Unit,
    onBack: () -> Unit,
    onRepos: () -> Unit,
    onAdd: (String?) -> Unit,
) =
    Page(stringResource(R.string.settings_title)) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        notices()
        ServersView(known, model, onAdd)
        WideButton(stringResource(R.string.native_toolbar_add_server)) { onAdd(null) }
        WideButton(stringResource(R.string.reposettings_menu_open), onClick = onRepos)
        appVersion()?.let { Detail(stringResource(R.string.android_app_version), it) }
        AppUpdateLine(update)
    }

/** With the commit it was built from, when the Play workflow built it. */
@Composable
private fun appVersion(): String? {
    val context = LocalContext.current
    return remember(context) { context.packageManager.getPackageInfo(context.packageName, 0).versionName }
}

@Composable
fun Detail(label: String, value: String) =
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(label, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
        Text(value, fontFamily = FontFamily.Monospace)
    }
