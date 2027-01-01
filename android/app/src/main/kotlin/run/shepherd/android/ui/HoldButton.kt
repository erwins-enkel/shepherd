package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameMillis
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

/** How long a hold takes. */
internal const val HOLD_MS = 1_000L

/** From this share of the hold on, letting go is no tap any more. */
internal const val TAP_SHARE = 0.4f

/** A stalled screen must not turn a touch into a hold. */
private const val MAX_FRAME_MS = 50L

/**
 * Returns once the finger was down for [HOLD_MS]; letting go cancels it. It counts the time itself, because
 * animations end at once where the operator turned them off. [frame] waits for the next frame and gives its time.
 */
internal suspend fun holding(frame: suspend () -> Long, onProgress: (Float) -> Unit) {
    var held = 0L
    var last = frame()
    while (held < HOLD_MS) {
        val now = frame()
        held += (now - last).coerceIn(0, MAX_FRAME_MS)
        last = now
        onProgress((held / HOLD_MS.toFloat()).coerceAtMost(1f))
    }
}

/**
 * Runs [onHold] once it was held long enough, after [onPress] when the finger went down. A short press is a
 * tap, as is TalkBack's double tap.
 */
@Composable
fun HoldButton(
    text: String,
    hint: String,
    enabled: Boolean,
    onTap: () -> Unit,
    onHold: () -> Unit,
    tint: Color = Palette.Red,
    onPress: () -> Unit = {},
) {
    val touches = remember { MutableInteractionSource() }
    val pressed by touches.collectIsPressedAsState()
    var progress by remember { mutableFloatStateOf(0f) }
    val press by rememberUpdatedState(onPress)
    val hold by rememberUpdatedState(onHold)
    // Letting go later than a tap calls it off.
    var held by remember { mutableStateOf(false) }
    LaunchedEffect(pressed) {
        if (pressed) {
            press()
            holding({ withFrameMillis { it } }) {
                progress = it
                if (it >= TAP_SHARE) held = true
            }
            progress = 0f
            hold()
            // The finger is still down: lifting it is no tap either.
            return@LaunchedEffect
        }
        // After the tap of this press was decided.
        held = false
        progress = 0f
    }
    Column(
        Modifier.fillMaxWidth()
            .drawBehind { drawRect(tint.copy(alpha = 0.25f), size = Size(size.width * progress, size.height)) }
            .clickable(touches, ripple(), enabled, role = Role.Button) { if (!held) onTap() }
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
        Text(text, color = if (enabled) tint else LocalContentColor.current.copy(alpha = 0.4f))
        Text(hint, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }
}
