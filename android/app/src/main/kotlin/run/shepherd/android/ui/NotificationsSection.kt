package run.shepherd.android.ui

import android.Manifest
import android.content.Intent
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.PushCategories
import run.shepherd.android.push.PushProblem
import run.shepherd.android.push.PushRegistration
import run.shepherd.android.push.PushState
import run.shepherd.android.push.PushStore
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerState

/** Asks for Android's permission once, after the first connection that works. */
@Composable
fun NotificationPermission(connection: ServerConnection, pushes: PushStore) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
    val server by connection.state.collectAsStateWithLifecycle()
    val push by connection.push.state.collectAsStateWithLifecycle()
    var asking by rememberSaveable { mutableStateOf(false) }
    val request =
        rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
            asking = false
            pushes.asked = true
            connection.push.refresh()
        }
    // Blocked also says that the phone has Google services.
    val due = server is ServerState.Reachable && push == PushState.Blocked
    LaunchedEffect(due) {
        if (due && !asking && !pushes.asked) {
            asking = true
            request.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}

/** Whether this server can reach this phone, and about what. */
@Composable
fun NotificationsSection(push: PushRegistration) {
    val state by push.state.collectAsStateWithLifecycle()
    Text(
        stringResource(R.string.native_ios_push_title),
        Modifier.semantics { heading() },
        color = Palette.Bright,
        style = MaterialTheme.typography.titleMedium,
    )
    when (val now = state) {
        PushState.Registering -> StatusLine(stringResource(R.string.native_ios_push_pending), Palette.Muted)
        PushState.NoGoogleServices -> StatusLine(stringResource(R.string.android_push_no_google), Palette.Muted)
        PushState.ServerWithoutPush -> StatusLine(stringResource(R.string.android_push_server_without), Palette.Muted)
        PushState.Blocked -> {
            StatusLine(stringResource(R.string.android_push_blocked), Palette.Red)
            val context = LocalContext.current
            WideButton(stringResource(R.string.android_push_open_settings)) {
                context.startActivity(
                    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                )
            }
        }
        is PushState.Failed -> {
            val problem =
                when (val why = now.problem) {
                    PushProblem.NoAddress -> Message(R.string.android_push_no_address)
                    is PushProblem.Server -> message(why.problem)
                }
            StatusLine(messageText(problem), Palette.Red)
            WideButton(stringResource(R.string.common_retry), onClick = push::refresh)
        }
        is PushState.Active -> {
            StatusLine(stringResource(R.string.native_ios_push_registered), Palette.Green)
            Text(stringResource(R.string.settings_push_cat_title), color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
            Categories(now.categories, enabled = !now.saving, push::setCategories)
            now.problem?.let {
                StatusLine("${stringResource(R.string.android_push_not_saved)} ${messageText(message(it))}", Palette.Red)
            }
        }
    }
}

@Composable
private fun Categories(on: PushCategories, enabled: Boolean, onChange: (PushCategories) -> Unit) {
    Category(stringResource(R.string.settings_push_cat_agent), on.agent, enabled) { onChange(on.copy(agent = it)) }
    Category(stringResource(R.string.settings_push_cat_reviews), on.reviews, enabled) { onChange(on.copy(reviews = it)) }
    Category(stringResource(R.string.settings_push_cat_ci), on.ci, enabled) { onChange(on.copy(ci = it)) }
}

@Composable
private fun Category(label: String, on: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) =
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(on, enabled, Role.Switch, onValueChange = onChange),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f))
        Switch(on, null, enabled = enabled)
    }
