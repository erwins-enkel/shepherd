package run.shepherd.android.ui

import androidx.compose.foundation.gestures.AnchoredDraggableState
import androidx.compose.foundation.gestures.DraggableAnchors
import androidx.compose.foundation.gestures.Orientation
import androidx.compose.foundation.gestures.anchoredDraggable
import androidx.compose.foundation.gestures.animateTo
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.offset
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.IntOffset
import kotlin.math.roundToInt

/**
 * [content] that a swipe to the left moves aside to uncover [actions]. However far or fast it is, a swipe only
 * uncovers them. A screen reader doesn't see them: [content] has to offer the same.
 */
@Composable
fun SwipeRow(
    open: Boolean,
    onOpen: (Boolean) -> Unit,
    enabled: Boolean,
    actions: @Composable () -> Unit,
    content: @Composable BoxScope.() -> Unit,
) {
    val state = remember { AnchoredDraggableState(false) }
    val report by rememberUpdatedState(onOpen)
    LaunchedEffect(open, enabled) { if (state.settledValue != (open && enabled)) state.animateTo(open && enabled) }
    LaunchedEffect(state) {
        var before = state.settledValue
        snapshotFlow { state.settledValue }
            .collect {
                if (it != before) report(it)
                before = it
            }
    }
    fun offset() = state.offset.takeUnless { it.isNaN() } ?: 0f
    Box(Modifier.anchoredDraggable(state, Orientation.Horizontal, enabled)) {
        Box(Modifier.matchParentSize()) {
            Box(
                Modifier.align(Alignment.CenterEnd)
                    .fillMaxHeight()
                    .onSizeChanged {
                        state.updateAnchors(
                            DraggableAnchors {
                                false at 0f
                                true at -it.width.toFloat()
                            }
                        )
                    }
                    .clearAndSetSemantics {}
            ) {
                // Behind a card that lets something through they would be seen all the time.
                if (enabled) actions()
            }
        }
        Box(Modifier.offset { IntOffset(offset().roundToInt(), 0) }, content = content)
    }
}
