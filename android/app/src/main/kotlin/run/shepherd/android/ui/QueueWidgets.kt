package run.shepherd.android.ui

import android.os.SystemClock
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import java.util.UUID
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.queues.SecondTap
import run.shepherd.android.queues.ServerQueues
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

/**
 * One connected server in a list of several. [name] is null when it is the only one. [paths] are those of the
 * picked repository there; none means all.
 */
class QueueSource(val server: UUID, val name: String?, val queues: ServerQueues, val paths: Set<String>) {
    /** Two servers may have the same session, task or repository. */
    fun key(row: String): String = "$server $row"

    fun asked(list: Shown<*>) = Asked(name, list, ::key)

    fun shows(repoPath: String): Boolean = paths.isEmpty() || repoPath in paths
}

/** What became of the last action on that server. */
@Composable
fun SourceOutcome(source: QueueSource, lane: ActionLane, more: @Composable () -> Unit = {}) =
    Column {
        if (source.name != null && (lane.busy || lane.feedback != null)) ServerName(source.name)
        LaneOutcome(lane)
        more()
    }

/** Which server a row is from. */
@Composable
fun ServerName(name: String) {
    val said = stringResource(R.string.native_ios_server_hint, name)
    Text(name, Modifier.semantics { contentDescription = said }, color = Palette.Muted, style = MaterialTheme.typography.labelMedium)
}

/** Why what [source] has may be out of date. */
fun LazyListScope.problem(key: String, source: Shown<*>, server: String? = null) {
    source.problem?.let { problem ->
        item("$key problem") { Notice(listOfNotNull(server, messageText(message(problem))).joinToString(": ")) }
    }
}

/** What one server was asked for. [name] is null when there is no other. */
class Asked(val name: String?, val source: Shown<*>, val key: (String) -> String = { it })

/** The rows of [source], or why there are none. */
fun LazyListScope.rows(key: String, source: Shown<*>, none: Boolean, empty: @Composable () -> String, rows: LazyListScope.() -> Unit) =
    rows(key, listOf(Asked(null, source)), none, empty, rows)

/**
 * The rows of all [lists], or why there are none: they are being read, they couldn't be read, or there really
 * is nothing, which [empty] says. A server that owes its answer is named, whatever the others have.
 */
fun LazyListScope.rows(key: String, lists: List<Asked>, none: Boolean, empty: @Composable () -> String, rows: LazyListScope.() -> Unit) {
    for (list in lists) {
        val source = list.source
        val problem = source.problem
        when {
            problem != null && !none -> problem(list.key(key), source, list.name)
            problem != null ->
                item(list.key("$key failed")) {
                    Column {
                        list.name?.let { ServerName(it) }
                        Failure(problem, Modifier.padding(4.dp), { source.read(); Unit }.takeUnless { source.loading })
                    }
                }
            !source.loaded ->
                item(list.key("$key loading")) {
                    Column {
                        list.name?.let { ServerName(it) }
                        Loading()
                    }
                }
        }
    }
    if (!none) rows()
    else if (lists.all { it.source.loaded && it.source.problem == null })
        item("$key empty") { Text(empty(), Modifier.padding(4.dp, 24.dp), color = Palette.Muted) }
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
