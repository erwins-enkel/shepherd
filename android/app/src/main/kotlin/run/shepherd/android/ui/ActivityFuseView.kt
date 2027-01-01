package run.shepherd.android.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.EaseInOut
import androidx.compose.animation.core.EaseOut
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay
import run.shepherd.android.herd.ActivityFuse
import run.shepherd.android.herd.FuseInput
import run.shepherd.android.herd.FuseState
import run.shepherd.android.herd.FuseTone

private const val CLOCK_MS = 1_000L
private const val REFILL_MS = 250

/**
 * The fuse of a working session (`ActivityFuse.svelte`): a fill that burns down towards the left, with a light
 * going back and forth over it. An error also widens the tip, so that it isn't told by colour alone. It says
 * nothing to a screen reader; whoever shows it says how recent the activity is. [background] fills the gaps of the
 * dashed track before the first activity.
 */
@Composable
fun ActivityFuseView(input: FuseInput, track: Color, background: Color, modifier: Modifier = Modifier) {
    val fuse = ActivityFuse.state(input, now(input))
    val motion = LocalMotionRest.current
    val scale = motion.scale
    val still = scale == 0f
    val level = remember { Animatable(fuse.level) }
    LaunchedEffect(fuse.level) {
        // Burning down is slow enough to follow the clock.
        if (fuse.level > level.value && !still) level.animateTo(fuse.level, tween(REFILL_MS, easing = EaseOut)) else level.snapTo(fuse.level)
    }
    val moving = !still && fuse.sweepMs > 0 && motion.awake
    val sweep by rememberUpdatedState(fuse.sweepMs)
    // At rest the light is at the tip.
    var phase by remember { mutableFloatStateOf(1f) }
    LaunchedEffect(moving, scale) {
        if (!moving) {
            phase = 1f
            return@LaunchedEffect
        }
        var before = withFrameNanos { it }
        while (true) withFrameNanos {
            phase = ActivityFuse.advance(phase, (it - before) / 1_000_000f / scale, sweep)
            before = it
        }
    }
    // Both are read here only, so a frame draws this line again and composes nothing.
    Canvas(modifier) { fuse(fuse, level.value, EaseInOut.transform(ActivityFuse.position(phase)).takeUnless { still }, track, background) }
}

/** The time, every second while it can be seen. A change of [input] reads it at once. */
@Composable
private fun now(input: FuseInput): Long {
    val owner = LocalLifecycleOwner.current
    val now by
        produceState(System.currentTimeMillis(), owner, input) {
            owner.repeatOnLifecycle(Lifecycle.State.STARTED) {
                while (true) {
                    value = System.currentTimeMillis()
                    delay(CLOCK_MS)
                }
            }
        }
    return now
}

/** [light]: where it is between the left end and the tip; null without one. */
private fun DrawScope.fuse(fuse: FuseState, level: Float, light: Float?, track: Color, background: Color) {
    val starting = fuse.tone == FuseTone.Starting
    val dash = 3.dp.toPx()
    if (starting) drawRect(background)
    drawLine(
        track,
        Offset(0f, center.y),
        Offset(size.width, center.y),
        size.height,
        pathEffect = if (starting) PathEffect.dashPathEffect(floatArrayOf(dash, dash)) else null,
    )
    if (fuse.tone == FuseTone.Empty) return
    val color =
        when (fuse.tone) {
            FuseTone.Error -> Palette.Red
            FuseTone.Quiet -> Palette.Muted
            else -> Palette.Amber
        }
    val bright = if (starting) Palette.LineBright else lerp(color, Palette.Bright, 0.4f)
    val tip = 2.dp.toPx()
    val fill = if (starting) size.width else (size.width * level).coerceAtLeast(tip)
    // The light has to stand out from the fill.
    if (!starting) drawRect(color.copy(alpha = fuse.intensity * if (light == null) 1f else 0.5f), size = Size(fill, size.height))
    if (light != null) {
        val band = 14.dp.toPx()
        val x = light * (fill - band)
        val glow = Brush.horizontalGradient(0f to Color.Transparent, 0.4f to bright, 0.6f to bright, 1f to Color.Transparent, startX = x, endX = x + band)
        clipRect(right = fill) { drawRect(glow, Offset(x, 0f), Size(band, size.height)) }
    }
    if (!starting) {
        val height = if (fuse.tone == FuseTone.Error) 7.dp.toPx() else size.height
        drawRect(bright, Offset(fill - tip, center.y - height / 2), Size(tip, height))
    }
}
