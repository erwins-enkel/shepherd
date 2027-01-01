package run.shepherd.android.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.Repo
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.queues.HeldEdit
import run.shepherd.android.queues.HeldRules
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.repo.RepoState
import run.shepherd.android.task.Repositories

private enum class HeldChoice { Repo, Branch, Engine }

/** Changes a task while it waits (`HeldQueueView.swift`). What isn't shown here stays as it is. */
@Composable
fun HeldEditSheet(queues: ServerQueues, edit: HeldEdit, repos: RepoState<List<Repo>>) {
    var choosing by rememberSaveable { mutableStateOf<HeldChoice?>(null) }
    LaunchedEffect(repos) { if (repos.value == null) repos.load() }
    val draft = edit.draft
    val input = edit.entry.input
    val busy = queues.holding.busy
    HeldSheet(busy, queues::leaveEdit) {
        Scrolling {
            SheetTitle(stringResource(R.string.topbar_held_edit))
            LaneOutcome(queues.holding)
            OutlinedTextField(
                draft.prompt,
                { edit.change(edit.draft.copy(prompt = it)) },
                Modifier.fillMaxWidth(),
                enabled = !busy,
                label = { Text(stringResource(R.string.newtask_prompt_label)) },
                minLines = 4,
                maxLines = 12,
            )
            Setting(stringResource(R.string.newtask_repo_label), HerdPartition.repoName(draft.repo), !busy && !HeldRules.repoFixed(input) && repos.value != null) {
                choosing = HeldChoice.Repo
            }
            repos.loadProblem?.let { Unread(problemText(it), repos::load) }
            HeldRules.droppedIssue(input, draft)?.let {
                StatusLine(stringResource(R.string.android_held_issue_dropped, it.number.toString()), Palette.Amber)
            }
            Setting(stringResource(R.string.newtask_branch_label), draft.branch.ifEmpty { "–" }, !busy && edit.branches != null) {
                choosing = HeldChoice.Branch
            }
            if (edit.branchesFailed) Unread(stringResource(R.string.android_held_branches_failed), edit::readBranches)
            val engine = listOfNotNull(draft.provider?.let { stringResource(providerLabel(it)) }, modelText(draft.model, details = false), effortText(draft.effort))
            Setting(stringResource(R.string.newtask_model_label), engine.joinToString(" · "), !busy) { choosing = HeldChoice.Engine }
            WideButton(stringResource(R.string.common_save), queues.live && !busy && HeldRules.canSave(draft), Palette.Green, queues::saveEdit)
            WideButton(stringResource(R.string.common_cancel), !busy, Palette.Muted, queues::giveUpEdit)
        }
    }
    choosing?.let { HeldChoiceSheet(it, queues, edit, repos.value.orEmpty()) { choosing = null } }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HeldChoiceSheet(choice: HeldChoice, queues: ServerQueues, edit: HeldEdit, repos: List<Repo>, onDismiss: () -> Unit) =
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        val draft = edit.draft
        when (choice) {
            HeldChoice.Repo ->
                HeldRepos(repos, { it.path == draft.repo || it.realPath == draft.repo }) {
                    edit.pick(it)
                    onDismiss()
                }
            HeldChoice.Branch ->
                BranchChoices(edit.branches?.branches.orEmpty(), draft.branch) {
                    edit.change(draft.copy(branch = it))
                    onDismiss()
                }
            HeldChoice.Engine -> {
                val mythos = queues.launching.facts?.settings?.mythosAvailable == true
                LazyColumn(Modifier.padding(bottom = 20.dp)) {
                    engine(
                        draft.provider,
                        draft.model,
                        draft.effort,
                        mythos,
                        onProvider = { edit.change(draft.on(it, mythos)) },
                        onModel = { edit.change(draft.with(model = it)) },
                        onEffort = { edit.change(draft.copy(effort = it)) },
                    )
                }
            }
        }
    }

/** A held task stays on its server, so only that one's repositories are offered. */
@Composable
private fun HeldRepos(repos: List<Repo>, selected: (Repo) -> Boolean, onPick: (Repo) -> Unit) =
    Searchable(stringResource(R.string.newtask_repo_label)) { search ->
        val found = Repositories.alphabetical(repos).filter { it.name.contains(search.trim(), ignoreCase = true) }
        items(found, key = { it.path }) { Choice(it.name, it.display, selected(it)) { onPick(it) } }
        if (found.isEmpty()) item("none") { Hint(stringResource(R.string.backlog_filter_none_match)) }
    }
