package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import run.shepherd.android.commands.CommandPull
import run.shepherd.android.commands.PullStage

/** Follows a list that is dragged down beyond its top. What a fling does doesn't count. */
private class PullConnection(private val density: Density, private val onRelease: (PullStage) -> Unit) : NestedScrollConnection {
    var pull by mutableStateOf(CommandPull())
        private set

    private fun move(pixels: Float) {
        pull = pull.to(pull.distance + with(density) { pixels.toDp().value } * RESISTANCE)
    }

    override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
        if (source != NestedScrollSource.UserInput || pull.distance == 0f || available.y >= 0) return Offset.Zero
        // On the way back the list stays at its top until the pull is undone.
        move(available.y)
        return Offset(0f, available.y)
    }

    override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
        if (source != NestedScrollSource.UserInput || available.y <= 0) return Offset.Zero
        if (!pull.pulling) pull = pull.begin()
        move(available.y)
        return Offset(0f, available.y)
    }

    override suspend fun onPreFling(available: Velocity): Velocity {
        if (!pull.pulling) return Velocity.Zero
        val stage = pull.stage
        pull = CommandPull()
        onRelease(stage)
        return if (stage == PullStage.Idle) Velocity.Zero else available
    }

    private companion object {
        /** As much as Material's pull to refresh follows the finger. */
        const val RESISTANCE = 0.5f
    }
}

/** Pulling [content] down opens the command bar, pulling further reads everything again. */
@Composable
fun CommandPullBox(refreshing: Boolean, onSearch: () -> Unit, onRefresh: () -> Unit, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    val density = LocalDensity.current
    val busy by rememberUpdatedState(refreshing)
    val search by rememberUpdatedState(onSearch)
    val refresh by rememberUpdatedState(onRefresh)
    val connection =
        remember(density) {
            PullConnection(density) {
                when (it) {
                    PullStage.Idle -> Unit
                    PullStage.Search -> search()
                    // It is being read already.
                    PullStage.Reload -> if (!busy) refresh()
                }
            }
        }
    Box(modifier.nestedScroll(connection)) {
        content()
        if (refreshing) LinearProgressIndicator(Modifier.fillMaxWidth().align(Alignment.TopCenter), color = Palette.Amber, trackColor = Palette.Line)
        PullHint(connection, Modifier.align(Alignment.TopCenter))
    }
}

@Composable
private fun PullHint(connection: PullConnection, modifier: Modifier) {
    val pull = connection.pull
    val haptics = LocalHapticFeedback.current
    LaunchedEffect(pull.stage) { if (pull.stage != PullStage.Idle) haptics.performHapticFeedback(HapticFeedbackType.GestureThresholdActivate) }
    if (pull.distance <= 8) return
    Text(
        stringResource(pull.stage.label),
        // TalkBack has named actions for both.
        modifier
            .clearAndSetSemantics {}
            .offset(y = (pull.distance / 4).coerceAtMost(32f).dp)
            .background(Palette.Panel, CircleShape)
            .border(1.dp, if (pull.stage == PullStage.Idle) Palette.Line else Palette.Amber, CircleShape)
            .padding(horizontal = 16.dp, vertical = 10.dp),
        color = if (pull.stage == PullStage.Idle) Palette.Muted else Palette.Amber,
    )
}
