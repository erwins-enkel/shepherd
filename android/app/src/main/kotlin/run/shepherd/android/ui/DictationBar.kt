package run.shepherd.android.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.PointerInputChange
import androidx.compose.ui.input.pointer.changedToUp
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import run.shepherd.android.R
import run.shepherd.android.dictation.Dictation
import run.shepherd.android.dictation.Dictation.State
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.dictation.Disclosure
import run.shepherd.android.dictation.Hold
import run.shepherd.android.dictation.Notice

private fun Context.mayRecord() =
    ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

/**
 * The microphone for one draft, and below or beside it what the recording does. [trailing] follows the microphone.
 * Leaving the screen or the app ends the recording and keeps its text.
 */
@Composable
fun DictationBar(dictations: Dictations, voice: Dictation, enabled: Boolean, trailing: @Composable RowScope.() -> Unit = {}) {
    val context = LocalContext.current
    var denied by remember { mutableStateOf(false) }
    val permission = rememberLauncherForActivityResult(RequestPermission()) { denied = !it }
    LifecycleResumeEffect(dictations, voice) {
        dictations.prepare()
        if (context.mayRecord()) denied = false
        onPauseOrDispose { voice.leave() }
    }
    LaunchedEffect(voice, enabled) { if (!enabled) voice.leave() }
    /** Whether a recording may start. If not, the operator gets to see why, and presses again afterwards. */
    val ready = {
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
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (voice.active) Preview(voice)
        val notice = if (denied) Notice.Denied else voice.notice
        if (notice != null && !voice.active) StatusLine(stringResource(noticeText(notice)), Palette.Red)
        if (notice == Notice.Denied)
            WideButton(stringResource(R.string.native_compose_voice_settings)) {
                val app = Uri.fromParts("package", context.packageName, null)
                context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app))
            }
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Language(dictations, enabled && !voice.active)
            if (voice.state == State.Locked)
                TextButton(voice::cancel) { Text(stringResource(R.string.common_cancel), color = Palette.Red) }
            Box(Modifier.weight(1f), contentAlignment = Alignment.Center) {
                if (voice.capturing) {
                    val seconds = voice.elapsed.inWholeSeconds
                    // Not read out: it would end up in the recording.
                    Text("%d:%02d".format(seconds / 60, seconds % 60), Modifier.clearAndSetSemantics {}, color = Palette.Bright)
                }
            }
            MicButton(voice, enabled && dictations.support != null, ready)
            trailing()
        }
        if (voice.canUndo) TextButton(voice::undo, enabled = enabled) { Text(stringResource(R.string.native_compose_voice_undo)) }
        else Text(stringResource(hint(voice)), color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }
    dictations.asking?.let { FirstUse(it, dictations, onClose = { dictations.asking = null }) { if (!context.mayRecord()) permission.launch(Manifest.permission.RECORD_AUDIO) } }
}

private fun hint(voice: Dictation): Int =
    when (voice.state) {
        State.Idle,
        State.Arming -> R.string.native_compose_voice_hint
        State.Recording -> R.string.android_voice_no_send
        State.Locked -> R.string.native_compose_voice_locked
        State.Cancelling -> R.string.native_compose_voice_slide_back
        State.Finalizing -> R.string.native_compose_voice_finalize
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

/** What the phone heard so far. Not read out: it would end up in the recording. */
@Composable
private fun Preview(voice: Dictation) =
    Column(
        Modifier.fillMaxWidth().background(Palette.Panel2).padding(10.dp).heightIn(max = 120.dp).verticalScroll(rememberScrollState(), reverseScrolling = true)
    ) {
        val discarding = voice.state == State.Cancelling
        val text =
            when {
                discarding -> stringResource(R.string.native_compose_voice_discard)
                voice.preview.isNotEmpty() -> voice.preview
                voice.live || voice.state == State.Arming -> "…"
                else -> stringResource(R.string.native_compose_voice_on_release)
            }
        if (voice.state == State.Recording)
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                for (way in listOf("‹ ${stringResource(R.string.native_compose_voice_cancel_swipe)}", "↑ ${stringResource(R.string.native_compose_voice_lock)}"))
                    Text(way, color = Palette.Muted, style = MaterialTheme.typography.labelMedium)
            }
        Text(text, color = if (discarding) Palette.Red else Palette.Ink)
        if (discarding && voice.preview.isNotEmpty())
            Text(voice.preview, color = Palette.Muted, textDecoration = TextDecoration.LineThrough)
    }

@Composable
private fun Language(dictations: Dictations, enabled: Boolean) {
    val german = dictations.language.startsWith("de")
    val label = "${stringResource(R.string.native_compose_voice_language)}: ${if (german) "Deutsch" else "English"}"
    TextButton({ dictations.speak(if (german) "en-US" else "de-DE") }, enabled = enabled) {
        Text(if (german) "DE" else "EN", Modifier.semantics { contentDescription = label })
    }
}

/** Hold to talk, slide left to cancel or up to lock. A tap, and TalkBack's double tap, starts and stops. */
@Composable
private fun MicButton(voice: Dictation, enabled: Boolean, ready: () -> Boolean) {
    val scope = rememberCoroutineScope()
    val hold = remember(voice) { Hold(voice, scope) }
    var place by remember { mutableStateOf<LayoutCoordinates?>(null) }
    val haptics = LocalHapticFeedback.current
    val mayStart by rememberUpdatedState(ready)
    LaunchedEffect(voice.state) {
        when (voice.state) {
            State.Recording,
            State.Locked,
            State.Cancelling -> haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            else -> Unit
        }
    }
    val label = stringResource(if (voice.capturing) R.string.native_compose_voice_stop else R.string.native_compose_voice_label)
    val status =
        stringResource(
            when {
                voice.capturing -> R.string.native_compose_voice_recording
                voice.state == State.Finalizing -> R.string.native_compose_voice_finalize
                else -> R.string.native_compose_voice_ready
            }
        )
    val cancel = stringResource(R.string.common_cancel)
    val usable = enabled && voice.state != State.Finalizing
    val color = if (voice.capturing) Palette.Red else Palette.Amber
    Box(
        Modifier.size(56.dp)
            .onGloballyPositioned { place = it }
            .alpha(if (enabled) 1f else 0.4f)
            .semantics {
                contentDescription = label
                stateDescription = status
                role = Role.Button
                if (usable)
                    onClick {
                        if (voice.capturing || mayStart()) voice.toggle()
                        true
                    }
                else disabled()
                if (voice.capturing)
                    customActions = listOf(CustomAccessibilityAction(cancel) { voice.cancel(); true })
            }
            .pointerInput(hold, enabled) {
                if (!enabled) return@pointerInput
                awaitEachGesture {
                    val down = awaitFirstDown()
                    down.consume()
                    if (!voice.active && !mayStart()) return@awaitEachGesture
                    // Within the window: the button moves when the keyboard goes.
                    fun PointerInputChange.spot() = place?.takeIf { it.isAttached }?.localToWindow(position) ?: position
                    val start = down.spot()
                    hold.down()
                    var lifted = false
                    try {
                        while (!lifted) {
                            val finger = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                            lifted = finger.changedToUp()
                            // Taken away by the system.
                            if (!lifted && !finger.pressed) break
                            val way = finger.spot() - start
                            hold.move(way.x.toDp().value, way.y.toDp().value)
                            finger.consume()
                        }
                    } finally {
                        if (lifted) hold.up() else hold.cancel()
                    }
                }
            }
            .drawBehind {
                val reach = if (voice.capturing) 1f + voice.level * 0.4f else 1f
                drawCircle(color.copy(alpha = 0.2f), size.minDimension / 2 * reach)
            }
            .padding(6.dp)
            .background(color, CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        if (voice.state == State.Arming || voice.state == State.Finalizing) CircularProgressIndicator(Modifier.size(22.dp), color = Palette.Bg)
        else Icon(painterResource(if (voice.state == State.Locked) R.drawable.ic_stop else R.drawable.ic_mic), null, tint = Palette.Bg)
    }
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
