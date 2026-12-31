package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.Decommission
import run.shepherd.android.actions.EndFacts
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.actions.PrChoice
import run.shepherd.android.actions.PrRead
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.actions.Unchecked
import run.shepherd.android.actions.Unfinished
import run.shepherd.android.api.models.ComposeLeftover
import run.shepherd.android.api.models.Session

/** What ends with the session, what is unfinished, and what happens to its pull request. */
@Composable
fun DecommissionSheet(actions: SessionActions, session: Session) =
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val end = actions.end
        val number = end.pullRequest?.number
        SheetTitle(
            if (number == null) stringResource(R.string.cardmenu_decommission)
            else stringResource(R.string.decommission_pr_title, number.toString())
        )
        Line(session.name, Palette.Bright)
        Line(
            if (number == null) stringResource(R.string.native_archive_confirm_body)
            else stringResource(R.string.decommission_pr_desc, session.name)
        )
        val facts = end.facts
        if (facts == null) Loading()
        else {
            actions.situation?.let { AtStake(facts, it) }
            Processes(facts, end, enabled = !actions.busy)
            if (end.settled) StatusLine(stringResource(R.string.android_end_pr_settled), Palette.Amber)
            if (end.stillMerging) StatusLine(stringResource(R.string.android_end_still_merging), Palette.Amber)
            ActionOutcome(actions)
            if (facts.pr == PrRead.Failed)
                WideButton(stringResource(R.string.common_retry), !end.reading && !actions.busy, onClick = end::read)
            Choices(end)
        }
    }

@Composable
private fun AtStake(facts: EndFacts, situation: ActionSituation) {
    for (item in facts.unfinished(situation))
        Line(
            stringResource(
                when (item) {
                    Unfinished.Working -> R.string.android_end_working
                    Unfinished.Waiting -> R.string.android_end_waiting
                    Unfinished.Uncommitted -> R.string.android_end_uncommitted
                    Unfinished.Unmerged -> R.string.android_end_unmerged
                }
            ),
            Palette.Amber,
        )
    for (item in facts.unchecked(situation))
        Line(
            stringResource(
                when (item) {
                    Unchecked.PullRequest -> R.string.android_end_pr_unchecked
                    Unchecked.Worktree -> R.string.android_end_worktree_unchecked
                }
            ),
            Palette.Amber,
        )
}

@Composable
private fun Processes(facts: EndFacts, end: Decommission, enabled: Boolean) {
    val running = facts.leftovers?.leftovers.orEmpty()
    if (running.isNotEmpty()) {
        Heading(stringResource(R.string.leftover_title))
        Line(stringResource(R.string.leftover_desc), Palette.Muted)
        for (process in running) Process(process, process.key in end.reap, enabled) { end.select(process.key, it) }
    }
    if (facts.processesUnknown) Line(stringResource(R.string.native_compose_probes_unavailable), Palette.Amber)
}

@Composable
private fun Process(process: ComposeLeftover, selected: Boolean, enabled: Boolean, onSelect: (Boolean) -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .toggleable(selected, enabled = enabled, role = Role.Checkbox, onValueChange = onSelect)
            .heightIn(min = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(selected, null, enabled = enabled)
        val port = process.port?.let { stringResource(R.string.leftover_port, it.toString()) }
        Text(listOfNotNull(process.name, port).joinToString(" · "), color = Palette.Ink)
    }

@Composable
private fun Choices(end: Decommission) {
    val pr = end.pullRequest
    for (choice in end.choices) {
        if (choice == PrChoice.Merge) for (notice in MergeConfirmations.notices(pr)) Line(text(notice), Palette.Amber)
        WideButton(
            stringResource(
                when (choice) {
                    PrChoice.Keep -> if (pr == null) R.string.cardmenu_decommission else R.string.decommission_pr_keep
                    PrChoice.Merge ->
                        if (MergeConfirmations.isTakeover(pr)) R.string.decommission_pr_merge_takeover
                        else R.string.decommission_pr_merge
                    PrChoice.Close -> R.string.decommission_pr_close
                }
            ),
            end.canConfirm(choice),
            Palette.Red,
        ) {
            end.confirm(choice)
        }
    }
}
