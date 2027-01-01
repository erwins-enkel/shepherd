package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.repo.RepoProject
import run.shepherd.android.repo.RepoTarget
import run.shepherd.android.repo.RepoTargets
import run.shepherd.android.repo.TargetSource
import run.shepherd.android.server.ServerConnection

/** Picks the one repository to show, or all of them. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RepoFilterSheet(
    repos: List<RepoChip>,
    selected: String?,
    connections: List<ServerConnection>,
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
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        LazyColumn {
            item {
                Text(
                    stringResource(R.string.repo_switcher_label),
                    Modifier.padding(horizontal = 20.dp, vertical = 8.dp).semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            item {
                Choice(stringResource(R.string.repos_sheet_all), repos.sumOf { it.count }, selected == null) { onPick(null) }
            }
            for (connection in connections.filter { it.repos.list.loadProblem != null })
                item(connection.profile.id.toString()) {
                    Column(Modifier.padding(horizontal = 20.dp)) {
                        StatusLine("${connection.profile.name}: ${stringResource(R.string.native_repo_status_unavailable)}", Palette.Amber)
                    }
                }
            items(repos, key = { it.name }) { repo ->
                Choice(repo.name, repo.count, repo.name == selected) { onPick(repo.name) }
                for (target in RepoTargets.of(repo.name, sources))
                    connections.firstOrNull { it.profile.id == target.server }?.let { TargetRow(target, it, onSettings) }
            }
        }
    }
}

@Composable
private fun Choice(name: String, count: Int, selected: Boolean, onClick: () -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .selectable(selected, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val color = if (selected) Palette.Amber else Palette.Ink
        Text(if (selected) "✓ $name" else name, Modifier.weight(1f), color = color)
        Text(count.toString(), Modifier.padding(start = 12.dp), color = Palette.Muted)
    }

/** Leads to the settings of one project, and says whether its machines share their rules. */
@Composable
private fun TargetRow(target: RepoTarget, connection: ServerConnection, onSettings: (RepoPlace) -> Unit) {
    val project = target.slug?.let(connection.repos::project)
    if (project != null) LaunchedEffect(project) { project.load() }
    val value = project?.value
    val status =
        when {
            project == null -> stringResource(R.string.native_repo_local_only)
            project.loadProblem != null -> stringResource(R.string.native_repo_status_unavailable)
            value == null -> stringResource(R.string.settings_loading)
            else -> text(RepoProject.status(value))
        }
    val place =
        target.slug?.let { RepoPlace.Rules(target.server, it) } ?: target.path?.let { RepoPlace.Local(target.server, it) } ?: return
    Column(
        Modifier.fillMaxWidth()
            .clickable(role = Role.Button) { onSettings(place) }
            .heightIn(min = 48.dp)
            .padding(start = 36.dp, end = 20.dp, bottom = 8.dp)
    ) {
        Text(stringResource(R.string.native_repo_open_settings, target.slug ?: target.name), color = Palette.Amber)
        Line(status, Palette.Muted, small = true)
    }
}
