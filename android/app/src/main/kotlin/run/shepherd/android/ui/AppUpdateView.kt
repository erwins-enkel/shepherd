package run.shepherd.android.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.updates.AppUpdate
import run.shepherd.android.updates.AppUpdate.Answer
import run.shepherd.android.updates.PlayStore

/** Above the session list, until it is dismissed for this version. */
@Composable
fun AppUpdateHint(update: AppUpdate) {
    val state by update.state.collectAsStateWithLifecycle()
    if (!state.hint) return
    Column {
        StatusLine(stringResource(R.string.android_app_update_available), Palette.Amber)
        Row {
            OpenPlay()
            TextButton(update::dismiss) { Text(stringResource(R.string.owed_dismiss), color = Palette.Muted) }
        }
    }
}

/** Below the app's version in the settings. */
@Composable
fun AppUpdateLine(update: AppUpdate) {
    val state by update.state.collectAsStateWithLifecycle()
    when (state.answer) {
        // A build from source has only its version.
        Answer.NotFromStore,
        Answer.Unknown -> Unit
        Answer.Current -> Line(stringResource(R.string.android_app_update_current), Palette.Muted, small = true)
        Answer.Failed -> Line(stringResource(R.string.android_app_update_failed), Palette.Amber, small = true)
        is Answer.Available -> {
            Line(stringResource(R.string.android_app_update_available), Palette.Amber, small = true)
            OpenPlay()
        }
    }
}

@Composable
private fun OpenPlay() {
    val open = rememberLinkOpener()
    val page = PlayStore.page(LocalContext.current.packageName)
    TextButton({ open(page) }) { Text(stringResource(R.string.android_app_update_open)) }
}
