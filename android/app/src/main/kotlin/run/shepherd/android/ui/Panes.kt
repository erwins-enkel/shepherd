package run.shepherd.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import run.shepherd.android.R

/** How the window is divided between the session list and what was opened from it. */
object Panes {
    /** Tablets and unfolded foldables. A phone on its side is wide enough too, but too low. */
    fun two(window: DpSize): Boolean = window.width >= 600.dp && window.height >= 480.dp

    /** The list needs room for its filters; beyond that the space belongs to the session. */
    fun list(window: DpSize): Dp = (window.width * 0.4f).coerceIn(300.dp, 400.dp)
}

/**
 * The list, and [detail] over it or beside it. Null is nothing open. One layout for both cases on purpose: saved
 * state is found again by its place in the composition, and folding must not lose it.
 */
@Composable
fun Panes(two: Boolean, list: @Composable () -> Unit, detail: (@Composable () -> Unit)?) =
    Row(Modifier.fillMaxSize()) {
        // Each side keeps clear only of the edges of the screen that it touches.
        val insets = WindowInsets.safeDrawing
        val window = LocalWindowInfo.current.containerDpSize
        if (two || detail == null)
            Box(if (two) Modifier.width(Panes.list(window)).consumeWindowInsets(insets.only(WindowInsetsSides.End)) else Modifier.weight(1f)) {
                list()
            }
        if (two) VerticalDivider(color = Palette.Line)
        if (two || detail != null)
            Box(Modifier.weight(1f).then(if (two) Modifier.consumeWindowInsets(insets.only(WindowInsetsSides.Start)) else Modifier)) {
                if (detail != null) detail() else NothingOpen()
            }
    }

/** What the right side shows while nothing is open. */
@Composable
private fun NothingOpen() =
    Surface(Modifier.fillMaxSize()) {
        Box(contentAlignment = Alignment.Center) {
            Text(stringResource(R.string.native_detail_no_selection), Modifier.padding(24.dp), color = Palette.Muted)
        }
    }

/** Keeps the lines of a page that has the whole window short enough to read. */
fun Modifier.readable(): Modifier = fillMaxWidth().wrapContentWidth(Alignment.CenterHorizontally).widthIn(max = 720.dp).fillMaxWidth()
