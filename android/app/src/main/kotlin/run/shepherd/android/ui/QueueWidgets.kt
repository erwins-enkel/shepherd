package run.shepherd.android.ui

import android.os.SystemClock
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.queues.SecondTap
import run.shepherd.android.queues.Shown

/** That one of these actions runs, and what became of the last one. */
@Composable
fun LaneOutcome(lane: ActionLane) {
    if (lane.busy) {
        val loading = stringResource(R.string.settings_loading)
        LinearProgressIndicator(Modifier.fillMaxWidth().semantics { contentDescription = loading })
    }
    lane.feedback?.let { FeedbackLine(it) { lane.feedback = null } }
}

/** Why what is below may be out of date. */
fun LazyListScope.problem(key: String, source: Shown<*>) {
    source.problem?.let { item("$key problem") { Notice(messageText(message(it))) } }
}

/**
 * The rows of [source], or why there are none: it is being read, it couldn't be read, or there really is
 * nothing, which [empty] says.
 */
fun LazyListScope.rows(key: String, source: Shown<*>, none: Boolean, empty: @Composable () -> String, rows: LazyListScope.() -> Unit) {
    val problem = source.problem
    when {
        !none -> {
            problem(key, source)
            rows()
        }
        problem != null -> item("$key failed") { Failure(problem, Modifier.padding(4.dp), { source.read(); Unit }.takeUnless { source.loading }) }
        !source.loaded -> item("$key loading") { Loading() }
        else -> item("$key empty") { Text(empty(), Modifier.padding(4.dp, 24.dp), color = Palette.Muted) }
    }
}

/** Does something only with a second tap, which [confirm] asks for. */
@Composable
fun SecondTapButton(text: String, confirm: String, window: Long, enabled: Boolean, color: Color, onConfirmed: () -> Unit) {
    val taps = remember(window) { SecondTap(window) }
    var asking by remember { mutableStateOf(false) }
    if (asking)
        LaunchedEffect(Unit) {
            delay(window)
            asking = false
        }
    WideButton(if (asking) confirm else text, enabled, if (asking) Palette.Red else color) {
        val second = taps.tap(SystemClock.elapsedRealtime())
        asking = !second
        if (second) onConfirmed()
    }
}

/** A sheet that can't be closed while [busy]: what is being sent can't be taken back. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HeldSheet(busy: Boolean, onDismiss: () -> Unit, content: @Composable () -> Unit) =
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        sheetGesturesEnabled = !busy,
        containerColor = Palette.Panel,
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = !busy, shouldDismissOnClickOutside = !busy),
    ) {
        Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) { content() }
    }
