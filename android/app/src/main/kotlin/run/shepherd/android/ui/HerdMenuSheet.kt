package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.queues.owedCount
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerState

/** Everything of the home screen that isn't needed all the time: usage, filters, the other views, servers and settings. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun HerdMenuSheet(
    state: HerdUiState,
    connections: List<ServerConnection>,
    /** The owed steps are counted for the picked repository. */
    repo: String?,
    onStatus: (HerdStatus) -> Unit,
    onOrigin: (SessionOrigin?) -> Unit,
    onLens: (HerdLens) -> Unit,
    onSettings: () -> Unit,
    onDismiss: () -> Unit,
) =
    ModalBottomSheet(onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Palette.Head) {
        val controls = state.controls
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 12.dp)) {
            for (connection in connections)
                key(connection) {
                    val reached by connection.state.collectAsStateWithLifecycle()
                    Column(Modifier.padding(horizontal = 20.dp, vertical = 8.dp), Arrangement.spacedBy(8.dp)) {
                        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) { Title(connection.profile.name) }
                            (reached as? ServerState.Reachable)?.let { Text(it.version, color = Palette.Muted, style = Readout) }
                        }
                        UsageSection(connection.usage)
                    }
                }
            HorizontalDivider(color = Palette.Line)
            Row(Modifier.fillMaxWidth()) {
                for (status in HerdStatus.entries)
                    Tally(status, state.tallies?.counts?.get(status) ?: 0.takeIf { state.tallies != null }, controls.lens.ofSessions && controls.status == status, Modifier.weight(1f)) {
                        onStatus(status)
                    }
            }
            HorizontalDivider(color = Palette.Line)
            val origins = state.origins
            if (controls.lens.ofSessions && SessionOrigin.offered(controls.origin, origins))
                Column(Modifier.padding(horizontal = 20.dp, vertical = 8.dp)) { OriginChips(origins, controls.origin, onOrigin) }
            fun lens(at: HerdLens) = controls.lens == at
            Entry(R.drawable.ic_done, stringResource(HerdLens.Ready.label), stringResource(HerdLens.Ready.description), lens(HerdLens.Ready)) { onLens(HerdLens.Ready) }
            Entry(R.drawable.ic_done, stringResource(R.string.gearmenu_done_lens), stringResource(HerdLens.Done.description), lens(HerdLens.Done)) { onLens(HerdLens.Done) }
            val queues = connections.map { it.queues }
            val owed = owedCount(queues, repo)
            Entry(
                R.drawable.ic_owed,
                stringResource(HerdLens.Open.label),
                "${stringResource(HerdLens.Open.description)}, ${owedText(owed, queues)}",
                lens(HerdLens.Open),
                value = owed?.toString() ?: "—",
                number = true,
            ) {
                onLens(HerdLens.Open)
            }
            val names = connections.joinToString { it.profile.name }
            val settings = stringResource(R.string.android_herd_menu_settings)
            Entry(R.drawable.ic_settings, settings, "$settings, $names", false, value = names, onClick = onSettings)
        }
    }

/** One number that filters by what it counts. */
@Composable
private fun Tally(status: HerdStatus, count: Int?, chosen: Boolean, modifier: Modifier, onClick: () -> Unit) {
    val name = stringResource(status.label)
    val said = count?.let { stringResource(R.string.topbar_tally_status_aria, name, it.toString()) } ?: name
    val what = if (chosen) stringResource(R.string.topbar_tally_clear_title) else stringResource(R.string.topbar_tally_filter_title, name)
    Column(
        modifier.edge(chosen)
            .selectable(chosen, role = Role.Button, onClick = onClick)
            .semantics(mergeDescendants = true) {
                onClick(what) {
                    onClick()
                    true
                }
            }
            .heightIn(min = 68.dp)
            .padding(vertical = 8.dp, horizontal = 4.dp),
        Arrangement.spacedBy(4.dp, Alignment.CenterVertically),
        Alignment.CenterHorizontally,
    ) {
        Text(count?.toString() ?: "—", Modifier.semantics { contentDescription = said }, color = statusColor(status), fontFamily = Mono, fontSize = 18.sp)
        Row(Modifier.clearAndSetSemantics {}, Arrangement.spacedBy(5.dp), Alignment.CenterVertically) {
            StatusMark(status)
            Text(name, color = Palette.Ink, fontSize = 12.sp)
        }
    }
}

@Composable
private fun Entry(icon: Int, text: String, description: String, chosen: Boolean, value: String? = null, number: Boolean = false, onClick: () -> Unit) =
    FlowRow(
        Modifier.fillMaxWidth()
            .clickable(role = Role.Button, onClick = onClick)
            .clearAndSetSemantics {
                contentDescription = description
                role = Role.Button
                selected = chosen
                onClick {
                    onClick()
                    true
                }
            }
            .heightIn(min = 52.dp)
            .padding(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        itemVerticalAlignment = Alignment.CenterVertically,
    ) {
        Row(Modifier.heightIn(min = 36.dp), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
            Icon(painterResource(icon), null, tint = if (chosen) Palette.Amber else Palette.Muted)
            Text(text, color = if (chosen) Palette.Amber else Palette.Ink)
        }
        if (value != null) Text(value, color = if (number) Palette.Bright else Palette.Muted, fontFamily = if (number) Mono else null, fontSize = 13.sp)
    }
