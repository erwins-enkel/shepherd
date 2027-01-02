package run.shepherd.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.repo.RepoProject
import run.shepherd.android.repo.RepoTarget
import run.shepherd.android.repo.RepoTargets
import run.shepherd.android.repo.TargetSource
import run.shepherd.android.server.ServerConnection

/** Picks the one repository to show, or all of them, and leads to their settings. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RepoFilterSheet(
    repos: List<RepoChip>,
    selected: String?,
    /** By repository, how many sessions wait for the operator. */
    blocked: Map<String, Int>,
    connections: List<ServerConnection>,
    /** Null where the list isn't about sessions. */
    byRepo: Boolean?,
    onLayout: (byRepo: Boolean) -> Unit,
    onSettings: (RepoPlace) -> Unit,
    onPick: (String?) -> Unit,
    onDismiss: () -> Unit,
) {
    for (connection in connections) LaunchedEffect(connection) { connection.repos.list.load() }
    val sources =
        connections.map { connection ->
            key(connection) {
                val feed by connection.feed.state.collectAsStateWithLifecycle()
                TargetSource(
                    connection.profile.id,
                    connection.repos.list.value.orEmpty(),
                    feed.machines.values.flatMap { it.herd.sessions },
                )
            }
        }
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Head) {
        LazyColumn {
            item {
                FlowRow(
                    Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    itemVerticalAlignment = Alignment.CenterVertically,
                ) {
                    Title(stringResource(R.string.repos_sheet_title))
                    if (byRepo != null)
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            val group = stringResource(R.string.herd_group_aria)
                            for ((option, label) in listOf(false to R.string.herd_group_stage, true to R.string.herd_group_repo)) {
                                val text = stringResource(label)
                                Pick(text, byRepo == option, "$group $text") { onLayout(option) }
                            }
                        }
                }
            }
            item {
                Choice(stringResource(R.string.repos_sheet_all), repos.sumOf { it.count }, blocked.values.sum(), selected == null, mono = false, { onPick(null) }) {
                    Spacer(Modifier.width(60.dp))
                }
            }
            for (connection in connections.filter { it.repos.list.loadProblem != null })
                item(connection.profile.id.toString()) {
                    Column(Modifier.padding(horizontal = 20.dp)) {
                        StatusLine("${connection.profile.name}: ${stringResource(R.string.native_repo_status_unavailable)}", Palette.RedText)
                    }
                }
            items(repos, key = { it.name }) { repo ->
                val targets = RepoTargets.of(repo.name, sources).filter { target -> target.place != null && connections.any { it.profile.id == target.server } }
                val only = targets.singleOrNull()
                Choice(repo.name, repo.count, blocked[repo.name] ?: 0, repo.name == selected, mono = true, { onPick(repo.name) }) {
                    if (only == null) Spacer(Modifier.width(60.dp))
                    else {
                        val status = connections.firstOrNull { it.profile.id == only.server }?.let { ruleStatus(only, it) }
                        val about = listOfNotNull(stringResource(R.string.native_repo_open_settings, only.slug ?: only.name), status).joinToString(". ")
                        Box(
                            Modifier.width(60.dp)
                                .fillMaxHeight()
                                .clickable(role = Role.Button) { only.place?.let(onSettings) }
                                .semantics { contentDescription = about },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(painterResource(R.drawable.ic_settings), null, tint = Palette.Muted)
                        }
                    }
                }
                // The same name in several places: each has settings of its own.
                if (targets.size > 1)
                    for (target in targets)
                        connections.firstOrNull { it.profile.id == target.server }?.let { TargetRow(target, it, onSettings) }
            }
            item { Spacer(Modifier.height(12.dp)) }
        }
    }
}

@Composable
private fun Choice(
    name: String,
    count: Int,
    blocked: Int,
    selected: Boolean,
    mono: Boolean,
    onClick: () -> Unit,
    trailing: @Composable () -> Unit,
) =
    Column {
        HorizontalDivider(color = Palette.Line)
        Row(
            Modifier.fillMaxWidth().background(if (selected) Palette.Sel else Color.Transparent).height(IntrinsicSize.Min).heightIn(min = 56.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val waiting = stringResource(R.string.topbar_blocked_label)
            Row(
                Modifier.weight(1f)
                    .fillMaxHeight()
                    .selectable(selected, role = Role.RadioButton, onClick = onClick)
                    .padding(start = 20.dp),
                Arrangement.spacedBy(16.dp),
                Alignment.CenterVertically,
            ) {
                Canvas(Modifier.size(12.dp)) { if (selected) check(Palette.Amber) }
                Text(name, Modifier.weight(1f), color = if (selected) Palette.Bright else Palette.Ink, fontFamily = if (mono) Mono else null, fontSize = 14.sp)
                if (blocked > 0) Text("! $blocked", Modifier.semantics { contentDescription = "$waiting $blocked" }, color = Palette.RedText, style = Readout)
                Text(count.toString(), Modifier.widthIn(min = 24.dp), color = Palette.Muted, textAlign = TextAlign.End, fontFamily = Mono, fontSize = 13.sp)
            }
            trailing()
        }
    }

private val RepoTarget.place: RepoPlace?
    get() = slug?.let { RepoPlace.Rules(server, it) } ?: path?.let { RepoPlace.Local(server, it) }

/** Whether the machines of a project share their rules. */
@Composable
private fun ruleStatus(target: RepoTarget, connection: ServerConnection): String {
    val project = target.slug?.let(connection.repos::project)
    if (project != null) LaunchedEffect(project) { project.load() }
    val value = project?.value
    return when {
        project == null -> stringResource(R.string.native_repo_local_only)
        project.loadProblem != null -> stringResource(R.string.native_repo_status_unavailable)
        value == null -> stringResource(R.string.settings_loading)
        else -> text(RepoProject.status(value))
    }
}

/** Leads to the settings of one project, and says whether its machines share their rules. */
@Composable
private fun TargetRow(target: RepoTarget, connection: ServerConnection, onSettings: (RepoPlace) -> Unit) {
    val status = ruleStatus(target, connection)
    val place = target.place ?: return
    Column(
        Modifier.fillMaxWidth()
            .clickable(role = Role.Button) { onSettings(place) }
            .heightIn(min = 48.dp)
            .padding(start = 48.dp, end = 20.dp, bottom = 8.dp)
    ) {
        Text(stringResource(R.string.native_repo_open_settings, target.slug ?: target.name), color = Palette.Ink)
        Line(status, Palette.Muted, small = true)
    }
}
