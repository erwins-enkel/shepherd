package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.Repo
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.queues.RepoOverride
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.repo.RepoState
import run.shepherd.android.task.Repositories

/** Repositories with a rule of their own instead of the filter's (`IOSRepoOverridesView`). Each choice is saved at once. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RepoOverridesSheet(queues: ServerQueues, repos: RepoState<List<Repo>>, onDismiss: () -> Unit) {
    LaunchedEffect(repos) { repos.load() }
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        val listed = repos.value?.let { all -> Repositories.alphabetical(all.filter { !it.hidden }) }
        // Above the list, so that it shows wherever the list is.
        Column(Modifier.padding(horizontal = 20.dp)) {
            if (!queues.live) StatusLine(stringResource(R.string.native_error_offline), Palette.Amber)
            LaneOutcome(queues.filtering)
        }
        Searchable(stringResource(R.string.settings_repo_overrides_title)) { search ->
            item("summary") { Hint(stringResource(R.string.settings_repo_overrides_summary)) }
            repos.loadProblem?.let { problem ->
                item("problem") {
                    Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        StatusLine(problemText(problem), Palette.Red)
                        if (listed != null) Line(stringResource(R.string.android_repo_stale), Palette.Amber)
                        WideButton(stringResource(R.string.common_retry), enabled = !repos.busy, onClick = repos::load)
                    }
                }
            }
            if (listed == null) {
                if (repos.loadProblem == null) item("loading") { Loading() }
                return@Searchable
            }
            val wanted = search.trim()
            val found = listed.filter { it.name.contains(wanted, ignoreCase = true) || it.display.contains(wanted, ignoreCase = true) }
            items(found, key = { "repo ${it.path}" }) { OverrideRow(it, queues, current = repos.loadProblem == null) }
            if (found.isEmpty())
                item("none") {
                    Hint(stringResource(if (listed.isEmpty()) R.string.settings_repo_overrides_none else R.string.backlog_filter_none_match))
                }
        }
    }
}

/** Nothing changes while the list isn't [current]: it may not be the real one any more. */
@Composable
private fun OverrideRow(repo: Repo, queues: ServerQueues, current: Boolean) {
    val filter = queues.filter ?: return
    var open by remember { mutableStateOf(false) }
    val stored = IssueFilterRules.override(filter, repo)
    val known = RepoOverride.entries.firstOrNull { it.stored == stored }
    val standard = stringResource(R.string.settings_repo_overrides_opt_standard)
    // A rule this app doesn't know is no default, so it shows as the server calls it.
    val rule = known?.let { stringResource(it.label) } ?: stored ?: standard
    val fork = if (repo.isFork) stringResource(R.string.upnext_filter_tag_fork) else null
    val name = stringResource(R.string.settings_repo_overrides_select_aria, repo.display)
    val state = listOfNotNull(rule, stored?.let { stringResource(R.string.settings_repo_overrides_differs) }, fork).joinToString()
    val enabled = current && queues.live && !queues.filtering.busy
    fun pick(to: RepoOverride?) {
        open = false
        // The menu may have been open when the list couldn't be read again.
        if (current) queues.filter?.let { queues.filter(IssueFilterRules.overridden(it, repo, to)) }
    }
    Box {
        Column(
            Modifier.fillMaxWidth()
                .heightIn(min = 48.dp)
                .clickable(enabled, role = Role.DropdownList) { open = true }
                .semantics {
                    contentDescription = name
                    stateDescription = state
                }
                .padding(horizontal = 20.dp, vertical = 12.dp)
        ) {
            Line(repo.name)
            Line(listOfNotNull(repo.display, fork).joinToString(" · "), Palette.Muted, small = true)
            Line("$rule ▾", if (stored != null && enabled) Palette.Amber else Palette.Muted)
        }
        DropdownMenu(open, { open = false }, containerColor = Palette.Panel2) {
            Option(standard, stored == null) { pick(null) }
            for (option in RepoOverride.entries) Option(stringResource(option.label), option == known) { pick(option) }
        }
    }
}

@Composable
private fun Option(name: String, picked: Boolean, onPick: () -> Unit) =
    DropdownMenuItem(
        text = { Text(if (picked) "✓ $name" else name, color = if (picked) Palette.Amber else Palette.Ink) },
        onClick = onPick,
        modifier = Modifier.semantics { selected = picked },
    )
