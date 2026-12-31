package run.shepherd.android.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.tween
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp

private const val HOLD_MS = 1_000

/** Runs [onHold] once it was held long enough. A short press is a tap, as is TalkBack's double tap. */
@Composable
fun HoldButton(text: String, hint: String, enabled: Boolean, onTap: () -> Unit, onHold: () -> Unit) {
    val touches = remember { MutableInteractionSource() }
    val pressed by touches.collectIsPressedAsState()
    val progress = remember { Animatable(0f) }
    val hold by rememberUpdatedState(onHold)
    // Letting go later than a tap calls it off.
    var held by remember { mutableStateOf(false) }
    LaunchedEffect(pressed) {
        if (pressed) {
            progress.animateTo(TAP_SHARE, tween((HOLD_MS * TAP_SHARE).toInt(), easing = LinearEasing))
            held = true
            progress.animateTo(1f, tween((HOLD_MS * (1 - TAP_SHARE)).toInt(), easing = LinearEasing))
            hold()
        }
        // After the tap of this press was decided.
        held = false
        progress.snapTo(0f)
    }
    Column(
        Modifier.fillMaxWidth()
            .drawBehind { drawRect(Palette.Red.copy(alpha = 0.25f), size = Size(size.width * progress.value, size.height)) }
            .clickable(touches, ripple(), enabled, role = Role.Button) { if (!held) onTap() }
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp)
    ) {
        Text(text, color = if (enabled) Palette.Red else LocalContentColor.current.copy(alpha = 0.4f))
        Text(hint, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }
}

/** From this share of the hold on, letting go is no tap any more. */
private const val TAP_SHARE = 0.4f
