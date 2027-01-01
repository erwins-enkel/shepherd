package run.shepherd.android.ui

import android.text.format.DateFormat
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import java.util.Date
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import run.shepherd.android.R
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.ActivityStatus
import run.shepherd.android.herd.SubagentRow
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** The agent's recent tool calls. [onShow] goes to one in the chat. [host]: the machine of a mirrored session. Read on entry, whenever the server reports activity, and on a pull. */
@Composable
fun ActivityView(connection: ServerConnection, id: String, host: String?, onShow: (call: String) -> Unit) {
    var entries by remember { mutableStateOf<List<ActivityEntry>?>(null) }
    var problem by remember { mutableStateOf<ServerProblem?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    val asked = remember { MutableStateFlow(0) }
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(connection, id, host, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            val reported = connection.feed.state.map { it.herdOf(id).activity[id] }.distinctUntilChanged()
            // Changes during a read are answered by one more read.
            combine(reported, asked, ::Pair).conflate().collect {
                try {
                    entries = connection.sessionsOn(host).activity(id)
                    problem = null
                } catch (e: ServerProblemException) {
                    problem = e.problem
                }
                refreshing = false
            }
        }
    }
    val refresh = {
        refreshing = true
        asked.update { it + 1 }
    }
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val herd = feed.herdOf(id)
    val subagents = remember(herd.subagents, id) { herd.subagents?.let { SubagentRow.of(it[id].orEmpty()) } }
    val time = DateFormat.getTimeFormat(LocalContext.current)
    val show = stringResource(R.string.artifactrow_show_in_chat)
    PullToRefreshBox(refreshing, refresh, Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.fillMaxSize(),
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (herd.backgroundBusy?.get(id) == true)
                item("background") { Line(stringResource(R.string.android_background_busy), Palette.Amber) }
            // A server doesn't pass them on for its machines.
            if (host == null && (subagents == null && feed.live || !subagents.isNullOrEmpty())) item("subagents") { SubagentSection(subagents) }
            val shown = entries
            problem?.let { item("problem") { Failure(it, retry = refresh.takeUnless { refreshing }) } }
            when {
                shown == null -> if (problem == null) item("loading") { Loading() }
                shown.isEmpty() -> item("empty") { Text(stringResource(R.string.activity_empty), color = Palette.Muted) }
                else ->
                    items(shown) { entry ->
                        SelectionContainer {
                            val call = entry.toolUseId
                            Column(
                                if (call == null) Modifier
                                else Modifier.clickable(onClickLabel = show, role = Role.Button) { onShow(call) }.heightIn(min = 48.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Row(Modifier.fillMaxWidth()) {
                                    ToolName(entry, Modifier.weight(1f))
                                    Text(
                                        time.format(Date(entry.ts)),
                                        color = Palette.Muted,
                                        style = MaterialTheme.typography.labelMedium,
                                    )
                                    if (call != null)
                                        Text(" ›", Modifier.clearAndSetSemantics {}, color = Palette.Amber, style = MaterialTheme.typography.labelMedium)
                                }
                                Text(entry.summary, color = Palette.Ink, style = MaterialTheme.typography.bodyMedium)
                            }
                        }
                    }
            }
        }
    }
}

/** A tool call that failed says so in words, not only in colour. */
@Composable
fun ToolName(call: ActivityEntry, modifier: Modifier = Modifier) {
    val failed = call.status == ActivityStatus.error
    Text(
        if (failed) "${call.tool} · ${stringResource(R.string.chat_tool_error)}" else call.tool,
        modifier,
        color = if (failed) Palette.Red else Palette.Bright,
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.SemiBold,
        style = MaterialTheme.typography.labelMedium,
    )
}
