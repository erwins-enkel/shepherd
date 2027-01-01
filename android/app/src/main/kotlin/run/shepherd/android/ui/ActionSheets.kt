package run.shepherd.android.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.ActionSheet
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.RelaunchForm
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.ComposeReplaceRequest.HandoffMode
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.machines.MachineWords
import run.shepherd.android.task.Repositories

/** The sheet of the action that needs more than a tap. It stays while its action is on the way, except for a merge. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ActionSheets(actions: SessionActions, session: Session, pullRequest: PrSituation? = null) {
    val sheet = actions.sheet ?: return
    val free = !actions.busy
    ModalBottomSheet(
        onDismissRequest = actions::dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        sheetGesturesEnabled = free,
        containerColor = Palette.Panel,
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = free, shouldDismissOnClickOutside = free),
    ) {
        when (sheet) {
            ActionSheet.Rename -> RenameSheet(actions)
            ActionSheet.Amend -> AmendSheet(actions, session)
            ActionSheet.Relaunch -> RelaunchSheet(actions, session)
            ActionSheet.RelaunchTrusted ->
                Form(R.string.cardmenu_relaunch_trusted, actions, R.string.native_ios_actions_relaunch_trusted_action, Palette.Red) {
                    Line(stringResource(R.string.native_ios_actions_relaunch_trusted_body))
                }
            ActionSheet.ContinueWith -> ContinueSheet(actions)
            ActionSheet.End -> DecommissionSheet(actions, session)
            ActionSheet.Merge -> MergeSheet(actions, session, pullRequest)
            ActionSheet.Comments -> ReviewFeedbackSheet(actions, pullRequest)
            ActionSheet.ClosePr -> ClosePrSheet(actions)
            ActionSheet.RequestReview -> RequestReviewSheet(actions)
        }
    }
}

/** Runs [onLeave] when what calls this leaves the screen, but not when the device is only turned. */
@Composable
fun OnLeave(key: Any?, onLeave: () -> Unit) {
    val activity = LocalActivity.current
    DisposableEffect(key) { onDispose { if (activity?.isChangingConfigurations != true) onLeave() } }
}

@Composable
fun SheetTitle(text: String) =
    Text(
        text,
        Modifier.semantics { heading() },
        color = Palette.Bright,
        style = MaterialTheme.typography.titleLarge,
    )

@Composable
private fun Form(
    title: Int,
    actions: SessionActions,
    submit: Int,
    color: Color = Palette.Amber,
    content: @Composable ColumnScope.() -> Unit,
) = Form(stringResource(title), actions, submit, color, content)

@Composable
private fun Form(
    title: String,
    actions: SessionActions,
    submit: Int,
    color: Color = Palette.Amber,
    content: @Composable ColumnScope.() -> Unit,
) =
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SheetTitle(title)
        content()
        ActionOutcome(actions)
        WideButton(stringResource(submit), actions.canSubmit, color, actions::submit)
    }

@Composable
private fun RenameSheet(actions: SessionActions) =
    Form(R.string.viewport_rename_aria, actions, R.string.common_save) {
        OutlinedTextField(
            actions.name,
            { actions.name = it },
            Modifier.fillMaxWidth(),
            enabled = !actions.busy,
            label = { Text(stringResource(R.string.cardmenu_rename)) },
            singleLine = true,
        )
    }

@Composable
private fun AmendSheet(actions: SessionActions, session: Session) =
    Form(stringResource(R.string.amend_title, session.name), actions, R.string.amend_submit) {
        OutlinedTextField(
            actions.amendment,
            { actions.amendment = it },
            Modifier.fillMaxWidth(),
            enabled = !actions.busy,
            label = { Text(stringResource(R.string.amend_submit)) },
            supportingText = {
                Text(stringResource(R.string.native_ios_actions_remaining, actions.amendmentRoom.toString()))
            },
            isError = actions.amendmentRoom < 0,
            minLines = 4,
        )
        Guard(stringResource(R.string.amend_steer_label), actions.steer, false, !actions.busy) { actions.steer = it }
        Line(stringResource(R.string.amend_original_task), Palette.Muted, small = true)
        Line(session.prompt)
    }

private val sandboxes =
    listOf(
        SandboxProfile.trusted to R.string.sandbox_profile_trusted,
        SandboxProfile.standard to R.string.sandbox_profile_standard,
        SandboxProfile.autonomous to R.string.sandbox_profile_autonomous,
    )

@Composable
private fun RelaunchSheet(actions: SessionActions, session: Session) {
    val form = actions.relaunch ?: return
    val free = !actions.busy
    var pickingRepo by rememberSaveable { mutableStateOf(false) }
    fun change(change: RelaunchForm.() -> RelaunchForm) {
        actions.relaunch = form.change()
    }
    Form(
        R.string.native_actions_relaunch_confirm_title,
        actions,
        R.string.native_actions_relaunch_confirm_action,
        Palette.Red,
    ) {
        Line(stringResource(R.string.native_actions_relaunch_confirm_body))
        Setting(stringResource(R.string.newtask_repo_label), HerdPartition.repoName(form.repo), free) { pickingRepo = true }
        OutlinedTextField(
            form.branch,
            { change { copy(branch = it) } },
            Modifier.fillMaxWidth(),
            enabled = free,
            label = { Text(stringResource(R.string.newtask_branch_label)) },
            singleLine = true,
        )
        Line(stringResource(R.string.newtask_sandbox_label), Palette.Muted, small = true)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            // The server can't take a sandbox back that was chosen for the session.
            val options = (if (form.submitted == null) listOf(null to R.string.newtask_sandbox_default) else emptyList()) + sandboxes
            for ((sandbox, label) in options) {
                val name = stringResource(label)
                Pick(name, form.sandbox == sandbox, name, free) { change { copy(sandbox = sandbox) } }
            }
        }
        OutlinedTextField(
            form.prompt,
            { change { copy(prompt = it) } },
            Modifier.fillMaxWidth(),
            enabled = free,
            label = { Text(stringResource(R.string.newtask_prompt_label)) },
            minLines = 4,
            maxLines = 12,
        )
    }
    if (pickingRepo)
        RelaunchRepoSheet(actions, session.repoPath, form.repo, { pickingRepo = false }) {
            change { copy(repo = it) }
            pickingRepo = false
        }
}

/** [own] is offered even if the server doesn't list it, or couldn't be asked. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RelaunchRepoSheet(
    actions: SessionActions,
    own: String,
    picked: String,
    onDismiss: () -> Unit,
    onPick: (String) -> Unit,
) =
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        val listed = Repositories.alphabetical(actions.repos.orEmpty())
        Searchable(stringResource(R.string.newtask_repo_label)) { search ->
            if (actions.reposFailed) item("failed") { Hint(stringResource(R.string.android_repos_load_failed)) }
            else if (actions.repos == null) item("loading") { Loading() }
            if (listed.none { it.path == own })
                item(own) { Choice(HerdPartition.repoName(own), own, picked == own) { onPick(own) } }
            for (repo in listed.filter { it.name.contains(search.trim(), ignoreCase = true) })
                item(repo.path) { Choice(repo.name, repo.display, picked == repo.path) { onPick(repo.path) } }
        }
    }

@Composable
private fun ContinueSheet(actions: SessionActions) {
    val form = actions.continueWith
    val choice = form.choice
    LazyColumn(Modifier.fillMaxWidth()) {
        item("title") {
            Column(Modifier.padding(horizontal = 20.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SheetTitle(stringResource(R.string.experiment_replace_title))
                // A move doesn't keep the session and its worktree.
                if (choice.target == null) Line(stringResource(R.string.experiment_continue_scope), Palette.Muted)
            }
        }
        engine(
            choice.provider,
            choice.model,
            choice.effort,
            form.mythosAvailable,
            form::pick,
            form::pickModel,
            form::pickEffort,
        )
        item("handoff") {
            Heading(stringResource(R.string.experiment_continue_handoff_label))
            val modes =
                listOf(
                    Triple(HandoffMode.resume, R.string.experiment_continue_mode_resume, R.string.experiment_continue_mode_resume_hint),
                    Triple(
                        HandoffMode.summarize,
                        R.string.experiment_continue_mode_summarize,
                        R.string.experiment_continue_mode_summarize_hint,
                    ),
                )
            for ((mode, name, hint) in modes)
                Choice(stringResource(name), stringResource(hint), choice.handoff == mode) { form.pick(mode) }
        }
        if (form.machines.isNotEmpty())
            item("machine") {
                Heading(stringResource(R.string.experiment_machine_label))
                val picked = choice.target ?: form.machines.first()
                for (machine in form.machines)
                    Choice(text(MachineWords.machine(machine, form.needsClone(machine))), null, machine.instanceId == picked.instanceId) {
                        form.pick(machine)
                    }
            }
        item("submit") {
            Column(Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (form.machinesFailed) StatusLine(stringResource(R.string.android_continue_machines_failed), Palette.Amber)
                if (choice.target != null) Line(stringResource(R.string.experiment_move_note), Palette.Muted)
                ActionOutcome(actions)
                val submit = choice.target?.let { stringResource(R.string.experiment_move_confirm, it.name) }
                WideButton(submit ?: stringResource(R.string.experiment_replace_confirm), actions.canSubmit, onClick = actions::submit)
            }
        }
    }
}
