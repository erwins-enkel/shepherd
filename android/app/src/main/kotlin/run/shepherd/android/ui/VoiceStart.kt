package run.shepherd.android.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import run.shepherd.android.R
import run.shepherd.android.dictation.Dictation
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.dictation.Disclosure
import run.shepherd.android.dictation.Notice

private fun Context.mayRecord() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

/** What a microphone button needs besides its [Dictation]. */
class VoiceStart(
    /** Why there is no recording, or what is wrong with the last one. */
    val notice: Notice?,
    /** Whether a recording may start. If not, the operator gets to see why, and presses again afterwards. */
    val ready: () -> Boolean,
)

/** Asks for consent and permission, and ends the recording with the screen or the app, keeping its text. */
@Composable
fun rememberVoiceStart(dictations: Dictations, voice: Dictation, enabled: Boolean): VoiceStart {
    val context = LocalContext.current
    var denied by remember { mutableStateOf(false) }
    val permission = rememberLauncherForActivityResult(RequestPermission()) { denied = !it }
    LifecycleResumeEffect(dictations, voice) {
        dictations.prepare()
        if (context.mayRecord()) denied = false
        onPauseOrDispose { voice.leave() }
    }
    LaunchedEffect(voice, enabled) { if (!enabled) voice.leave() }
    if (dictations.asker === voice)
        dictations.asking?.let {
            FirstUse(it, dictations, onClose = { dictations.asking = null }) { if (!context.mayRecord()) permission.launch(Manifest.permission.RECORD_AUDIO) }
        }
    return VoiceStart(if (denied) Notice.Denied else voice.notice) {
        dictations.asker = voice
        val open = dictations.disclosure
        when {
            dictations.support == null -> false
            open != null -> {
                dictations.asking = open
                false
            }
            !context.mayRecord() -> {
                permission.launch(Manifest.permission.RECORD_AUDIO)
                false
            }
            else -> true
        }
    }
}

@Composable
fun VoiceNotice(notice: Notice) {
    val context = LocalContext.current
    StatusLine(stringResource(noticeText(notice)), Palette.Red)
    if (notice == Notice.Denied)
        WideButton(stringResource(R.string.native_compose_voice_settings)) {
            val app = Uri.fromParts("package", context.packageName, null)
            context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app))
        }
}

private fun noticeText(notice: Notice): Int =
    when (notice) {
        Notice.Denied -> R.string.native_compose_voice_denied
        Notice.Unsupported -> R.string.native_compose_voice_unsupported
        Notice.Failed -> R.string.native_compose_voice_error
        Notice.Incomplete -> R.string.native_compose_voice_incomplete
        Notice.Interrupted -> R.string.native_compose_voice_interrupted
        Notice.Limit -> R.string.native_compose_voice_limit
    }

/** Says where the recording goes, before the first one. */
@Composable
private fun FirstUse(disclosure: Disclosure, dictations: Dictations, onClose: () -> Unit, onAgreed: () -> Unit) {
    val agree = {
        dictations.agree(disclosure)
        onClose()
        onAgreed()
    }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(R.string.android_voice_first_title)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                when (disclosure) {
                    Disclosure.OnDevice -> Text(stringResource(R.string.android_voice_on_device))
                    Disclosure.Online -> Text(stringResource(R.string.android_voice_online))
                    Disclosure.ServerOnly -> Text(stringResource(R.string.android_voice_server_only))
                }
                if (disclosure != Disclosure.ServerOnly) Text(stringResource(R.string.android_voice_also_server))
                Text(stringResource(R.string.android_voice_never_sends))
                if (disclosure == Disclosure.Online) {
                    if (dictations.support?.downloadable == true)
                        WideButton(stringResource(R.string.android_voice_download)) {
                            onClose()
                            dictations.download()
                        }
                    if (dictations.serverCan)
                        WideButton(stringResource(R.string.android_voice_use_server)) {
                            dictations.useServerOnly()
                            onClose()
                            onAgreed()
                        }
                }
            }
        },
        confirmButton = { TextButton(agree) { Text(stringResource(R.string.native_compose_voice_allow)) } },
        dismissButton = { TextButton(onClose) { Text(stringResource(R.string.common_cancel)) } },
    )
}
