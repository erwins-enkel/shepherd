package run.shepherd.android.ui

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.unit.dp

private val Colors =
    darkColorScheme(
        primary = Palette.Amber,
        onPrimary = Palette.Bg,
        secondary = Palette.Green,
        onSecondary = Palette.Bg,
        tertiary = Palette.Blue,
        onTertiary = Palette.Bg,
        error = Palette.Red,
        onError = Palette.Bg,
        background = Palette.Bg,
        onBackground = Palette.Ink,
        surface = Palette.Bg,
        onSurface = Palette.Ink,
        surfaceVariant = Palette.Panel2,
        onSurfaceVariant = Palette.Muted,
        surfaceContainer = Palette.Panel,
        outline = Palette.Line,
        outlineVariant = Palette.Line,
    )

val CornerRadius = 6.dp
private val Corner = RoundedCornerShape(CornerRadius)

/** Shepherd is dark on every device setting, like the iPhone app. */
@Composable
fun ShepherdTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = Colors,
        shapes = Shapes(extraSmall = Corner, small = Corner, medium = Corner),
        content = content,
    )
}
