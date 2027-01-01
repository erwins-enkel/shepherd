package run.shepherd.android.ui

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.RepoConfigMachine
import run.shepherd.android.repo.RepoProject
import run.shepherd.android.repo.valueWords

/** The changed rules before they become a commit. */
@Composable
fun RulesConfirmation(project: RepoProject, onClose: () -> Unit) {
    val changes = project.draft?.changes.orEmpty()
    // They are saved, or were dropped.
    LaunchedEffect(changes.isEmpty()) { if (changes.isEmpty()) onClose() }
    HeldSheet(project.busy, onClose) {
        Scrolling {
            SheetTitle(stringResource(R.string.native_repo_confirm_title))
            Line(stringResource(R.string.native_repo_review_changes, changes.size.toString()), Palette.Muted)
            for (change in changes)
                Line(
                    "${stringResource(change.rule.label)}: ${text(valueWords(change.rule, change.before))} → ${text(valueWords(change.rule, change.after))}"
                )
            Commit(project)
            for (machine in project.value?.machines.orEmpty()) {
                val adopts = if (machine.reachable) R.string.native_repo_adoption_ready else R.string.native_repo_adopt_later
                Line(stringResource(adopts, machine.name), Palette.Muted, small = true)
            }
            Save(project, R.string.native_repo_confirm, changes.isNotEmpty(), project::saveRules, onClose)
        }
    }
}

/** One value for every rule that differs. */
@Composable
fun MergeSheet(project: RepoProject) {
    val merge = project.merge ?: return
    HeldSheet(project.busy, project::endMerge) {
        Scrolling {
            SheetTitle(stringResource(R.string.native_repo_merge_title))
            Line(stringResource(R.string.native_repo_merge_hint))
            if (!merge.project.differences.complete) Line(stringResource(R.string.native_repo_merge_incomplete), Palette.Amber)
            for (rule in merge.differing) {
                val options =
                    merge.project.machines.mapNotNull { machine ->
                        merge.value(rule, machine.instanceId)?.let { machine.instanceId to "${machine.name} · ${text(valueWords(rule, it))}" }
                    }
                PickRow(RowInfo(stringResource(rule.label)), options, merge.selections[rule], !project.busy) { project.select(rule, it) }
            }
            Line(stringResource(R.string.native_repo_equal_rules, merge.equal.size.toString()), Palette.Muted)
            if (merge.needsLeader) {
                if (merge.project.differences.multipleAutoDrain.size > 1) Line(stringResource(R.string.native_repo_multiple_drain), Palette.Amber)
                LeaderPicker(project, merge.leader, project::selectLeader)
            }
            Commit(project)
            Save(project, R.string.native_repo_merge_save, merge.ready, project::saveMerge, project::endMerge)
        }
    }
}

@Composable
fun LeaderSheet(project: RepoProject) =
    HeldSheet(project.busy, project::endLeader) {
        Scrolling {
            SheetTitle(stringResource(R.string.native_repo_switch_leader))
            LeaderPicker(project, project.nextLeader, project::pickLeader)
            Commit(project)
            Save(project, R.string.native_repo_switch_save, project.leaderReady, project::saveLeader, project::endLeader)
        }
    }

@Composable
private fun LeaderPicker(project: RepoProject, selected: String?, onPick: (String) -> Unit) {
    if (project.value?.leitrechner?.reachable == false) Line(stringResource(R.string.native_repo_jobs_paused), Palette.Amber)
    val machines = project.value?.machines.orEmpty().filter { it.membership != RepoConfigMachine.Membership.absent }
    PickRow(
        RowInfo(stringResource(R.string.native_repo_leader)),
        machines.map { it.instanceId to "${it.name} · ${reachability(project, it)}" },
        // One that isn't there any more has no name to show.
        selected.takeIf { id -> machines.any { it.instanceId == id } },
        !project.busy,
        closed = machines.filter { !it.reachable || it.config == null }.map { it.instanceId }.toSet(),
        onPick = onPick,
    )
    Line(stringResource(R.string.native_repo_leader_returns), Palette.Muted, small = true)
}

@Composable
private fun Commit(project: RepoProject) {
    Line("${stringResource(R.string.native_repo_commit_message)}: chore(shepherd): set repo rules")
    Line(stringResource(R.string.native_repo_commit_effect), Palette.Muted, small = true)
    project.writer?.let { Line(stringResource(R.string.native_repo_writer, it.name), Palette.Muted, small = true) }
}

@Composable
private fun Save(project: RepoProject, label: Int, ready: Boolean, onSave: () -> Unit, onClose: () -> Unit) {
    SaveProblemView(project)
    if (project.loadProblem != null) StatusLine(stringResource(R.string.android_repo_stale), Palette.Amber)
    if (project.writer == null) StatusLine(stringResource(R.string.native_repo_no_writer), Palette.Amber)
    if (project.busy) Loading()
    WideButton(stringResource(label), enabled = ready && project.editable && project.writer != null, onClick = onSave)
    TextButton(onClose, enabled = !project.busy) { Text(stringResource(R.string.common_close)) }
}
