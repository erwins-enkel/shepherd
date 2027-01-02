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
        surfaceVariant = Palette.Sel,
        onSurfaceVariant = Palette.Muted,
        surfaceContainerLowest = Palette.Inset,
        surfaceContainerLow = Palette.Head,
        surfaceContainer = Palette.Panel,
        surfaceContainerHigh = Palette.Panel,
        surfaceContainerHighest = Palette.Sel,
        outline = Palette.LineBright,
        outlineVariant = Palette.Line,
    )

private val Control = RoundedCornerShape(2.dp)
private val Raised = RoundedCornerShape(12.dp)

/** Shepherd is dark on every device setting, like the iPhone app. */
@Composable
fun ShepherdTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = Colors,
        typography = ShepherdType,
        shapes = Shapes(extraSmall = Control, small = Control, medium = Control, extraLarge = Raised),
        content = content,
    )
}
