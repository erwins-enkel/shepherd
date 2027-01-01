package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.RadioButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.merge.EpicMerge
import run.shepherd.android.merge.MergeRowRules

/** What is about to be merged, as it was just read, and how (`IOSMergeConfirmationSheet.swift`). */
@Composable
fun MergeSheet(actions: SessionActions, session: Session, at: PrSituation?) =
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val merge = actions.merge
        val git = merge.candidate
        val takeover = MergeConfirmations.isTakeover(git)
        val title = if (takeover) R.string.mergeconfirm_title_takeover else R.string.mergeconfirm_title
        SheetTitle(
            if (git == null) stringResource(R.string.mergeconfirm_eyebrow) else stringResource(title, git.number.toString())
        )
        if (merge.reading) Loading()
        if (git != null) {
            for (notice in MergeConfirmations.notices(git)) Line(text(notice), Palette.Amber)
            Facts(git, session)
            at?.epic?.takeIf { git.kind != ForgeKind.local }?.let { IntoEpic(it) }
            Guard(stringResource(R.string.native_merge_delete_branch), merge.deleteBranch, false, !actions.busy) {
                merge.deleteBranch = it
            }
        }
        // What locked it while the sheet was open.
        if (git != null && at != null) merge.lock(git, at)?.let { StatusLine(text(it), Palette.Amber) }
        ActionOutcome(actions)
        when {
            git != null ->
                WideButton(
                    stringResource(
                        when {
                            takeover -> R.string.mergeconfirm_confirm_takeover
                            else -> MergeRowRules.mergeLabel(git, at?.epic != null)
                        }
                    ),
                    merge.canConfirm,
                    if (takeover) Palette.Amber else Palette.Green,
                    merge::confirm,
                )
            !merge.reading -> WideButton(stringResource(R.string.android_plan_check_again), !actions.busy, onClick = merge::read)
        }
        WideButton(stringResource(R.string.common_cancel), !actions.busy, Palette.Muted, actions::dismiss)
    }

@Composable
private fun Facts(git: GitState, session: Session) {
    val unknown = stringResource(R.string.mergeconfirm_value_unknown)
    Fact(R.string.mergeconfirm_field_repo, HerdPartition.repoName(session.repoPath))
    Fact(R.string.mergeconfirm_field_pr, "#${git.number} ${git.title.orEmpty()}")
    Fact(R.string.mergeconfirm_field_target, git.baseRefName ?: unknown)
    Fact(R.string.native_ios_actions_revision, git.headSha?.take(7) ?: unknown)
    git.mergeMethod
        ?.takeIf { it != MergeMethod.unknown_default_open_api }
        ?.let { Fact(R.string.mergeconfirm_field_method, it.value) }
}

/** Where a child of an epic lands, which isn't the default branch. */
@Composable
private fun IntoEpic(epic: EpicMerge) {
    Line(stringResource(R.string.gitrail_merge_into_epic_tip_summary, epic.branch), small = true)
    Line(stringResource(R.string.gitrail_merge_into_epic_tip_target_body), Palette.Muted, small = true)
    if (epic.stopped) Line(stringResource(R.string.gitrail_merge_into_epic_tip_run_body), Palette.Muted, small = true)
}

@Composable
fun Fact(label: Int, value: String) =
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Line(stringResource(label), Palette.Muted, small = true)
        Line(value, Palette.Bright)
    }

@Composable
fun Method(name: String, selected: Boolean, enabled: Boolean, hint: String? = null, onPick: () -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .selectable(selected, enabled, Role.RadioButton, onClick = onPick)
            .heightIn(min = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected, null, enabled = enabled)
        Column {
            Line(name, if (enabled) Palette.Ink else Palette.Muted)
            if (hint != null) Line(hint, Palette.Muted, small = true)
        }
    }
