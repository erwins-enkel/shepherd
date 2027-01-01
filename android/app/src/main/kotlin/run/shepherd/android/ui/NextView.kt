package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.queues.HeldRules
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.queues.TrainPlan
import run.shepherd.android.queues.UpNextPrRules
import run.shepherd.android.queues.UpNextRules
import run.shepherd.android.queues.UpNextSort

/** What is picked in Next. [paths] are those of [repo]; none means all. */
class NextPicks(
    val repo: String?,
    val paths: Set<String>,
    val sort: UpNextSort,
    /** The groups shown in full. */
    val expanded: Set<String>,
    val onExpand: (String) -> Unit,
    val onSort: () -> Unit,
    val onFilter: () -> Unit,
    val onOpenSession: (String) -> Unit,
)

/** What could start next: held tasks, pull requests that wait for the operator, and issues (`IOSUpNextView.swift`). */
fun LazyListScope.nextView(queues: ServerQueues, picks: NextPicks) {
    item("next outcome") {
        Column {
            LaneOutcome(queues.next)
            queues.started?.let { id ->
                TextButton({
                    queues.started = null
                    picks.onOpenSession(id)
                }) {
                    Text(stringResource(R.string.ctxmenu_open_session))
                }
            }
        }
    }
    held(queues, picks)
    item("next picks") { Picks(queues, picks) }
    pullRequests(queues, picks)
    issues(queues, picks)
}

private fun LazyListScope.held(queues: ServerQueues, picks: NextPicks) {
    val tasks = queues.held.value.filter { picks.paths.isEmpty() || it.repoPath in picks.paths }
    problem("held", queues.held)
    if (tasks.isNotEmpty()) item("held title") { Title(stringResource(R.string.topbar_held_title)) }
    item("held outcome") { Column { LaneOutcome(queues.holding) } }
    items(tasks, key = { "held ${it.id}" }) { HeldTask(it, queues) }
}

@Composable
private fun HeldTask(entry: HeldQueueEntry, queues: ServerQueues) = Card {
    var full by rememberSaveable(entry.id) { mutableStateOf(false) }
    var discarding by rememberSaveable(entry.id) { mutableStateOf(false) }
    val enabled = queues.live && !queues.holding.busy
    val issue = entry.input.issueRef
    Line(
        listOfNotNull(HerdPartition.repoName(entry.repoPath), issue?.let { "#${it.number} ${it.title}" }, age(entry.createdAt))
            .joinToString(" · "),
        Palette.Muted,
        small = true,
    )
    Text(
        entry.input.prompt,
        Modifier.clickable { full = !full },
        color = Palette.Ink,
        maxLines = if (full) Int.MAX_VALUE else 3,
        overflow = TextOverflow.Ellipsis,
        style = MaterialTheme.typography.bodyMedium,
    )
    Line(stringResource(HeldRules.reason(entry.reason)), Palette.Amber, small = true)
    entry.afterDesig?.let { Line(it, Palette.Muted, small = true) }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton({ queues.spawn(entry) }, enabled = enabled) { Text(stringResource(R.string.topbar_held_spawn_now)) }
        TextButton({ discarding = true }, enabled = enabled) {
            Text(stringResource(R.string.topbar_held_discard), color = if (enabled) Palette.Red else Palette.Muted)
        }
    }
    if (discarding)
        Confirmation(
            stringResource(R.string.native_held_discard_confirm),
            entry.input.prompt.take(200),
            stringResource(R.string.topbar_held_discard),
            { discarding = false },
        ) {
            queues.discard(entry)
        }
}

@Composable
fun Confirmation(title: String, body: String, confirm: String, onClose: () -> Unit, onConfirm: () -> Unit) =
    Confirmation(title, body, confirm, Palette.Red, onClose, onConfirm)

@Composable
fun Confirmation(title: String, body: String, confirm: String, color: Color, onClose: () -> Unit, onConfirm: () -> Unit) =
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = { Text(body) },
        confirmButton = {
            TextButton({
                onClose()
                onConfirm()
            }) {
                Text(confirm, color = color)
            }
        },
        dismissButton = { TextButton(onClose) { Text(stringResource(R.string.common_cancel)) } },
    )

@Composable
private fun Picks(queues: ServerQueues, picks: NextPicks) =
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val filter = queues.filter
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val sort = stringResource(picks.sort.label)
            Pick("$sort ▾", false, stringResource(R.string.upnext_sort_by, sort), onClick = picks.onSort)
            if (filter != null) {
                val rules = IssueFilterRules.chips(filter).size
                Pick(
                    if (rules == 0) stringResource(R.string.native_ios_upnext_pr_toolbar_filter_none)
                    else stringResource(R.string.native_ios_upnext_filter_button, rules.toString()),
                    rules > 0,
                    stringResource(R.string.upnext_filter_button_aria, rules.toString()),
                    onClick = picks.onFilter,
                )
            }
        }
        val hidden = IssueFilterRules.hidden(queues.upNext.value?.filter, picks.paths)
        if (hidden > 0) Line(stringResource(R.string.upnext_filter_hidden_count, hidden.toString()), Palette.Muted, small = true)
        UpNextRules.coldSkipped(queues.upNext.value)?.let { Line(text(it), Palette.Muted, small = true) }
        if ((queues.upNext.value?.failedRepoCount ?: 0) > 0) Notice(stringResource(R.string.android_details_missing))
    }

private fun LazyListScope.pullRequests(queues: ServerQueues, picks: NextPicks) {
    val groups = UpNextPrRules.groups(UpNextPrRules.known(queues.recommendations), picks.sort, picks.paths)
    if (groups.isEmpty()) return
    item("prs") { Title(stringResource(R.string.native_ios_upnext_pr_section)) }
    for (group in groups) {
        item("prs ${group.band}") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { Line(text(UpNextPrRules.title(group.band)), Palette.Muted) }
                // Without one, each row says what it waits for.
                UpNextPrRules.trainPlan(group.prs)?.let { TrainButton(queues, it) }
            }
        }
        items(group.prs, key = { "pr ${UpNextPrRules.key(it)}" }) { PrRow(it) { queues.open(it) } }
    }
}

@Composable
private fun TrainButton(queues: ServerQueues, plan: TrainPlan) {
    val said = stringResource(R.string.native_ios_upnext_pr_train_aria)
    TextButton({ queues.askTrain(plan) }, enabled = queues.live && !queues.next.busy) {
        Text(stringResource(R.string.native_ios_upnext_pr_train_button), Modifier.semantics { contentDescription = said })
    }
}

@Composable
private fun PrRow(pr: UpNextPr, onOpen: () -> Unit) {
    val status = UpNextPrRules.status(pr)
    val said =
        stringResource(
            R.string.native_ios_upnext_pr_row_aria,
            pr.number.toString(),
            pr.title,
            status.map { text(it.text) }.joinToString(),
            pr.repoLabel,
        )
    Box(Modifier.clickable(onClick = onOpen).semantics(mergeDescendants = true) { contentDescription = said }) {
        Card {
            Line("#${pr.number} ${pr.title}", Palette.Bright)
            Line(listOf(pr.repoLabel, "@${pr.author}", age(pr.createdAt)).joinToString(" · "), Palette.Muted, small = true)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                for (token in status) Line("${if (token.dot) "● " else ""}${text(token.text)}", color(token.tint), small = true)
            }
        }
    }
}

private fun LazyListScope.issues(queues: ServerQueues, picks: NextPicks) {
    val source = queues.upNext
    val groups = UpNextRules.groups(queues.recommendations, picks.sort, picks.paths)
    when (UpNextRules.phase(source.value, source.loaded, source.problem != null, groups.isNotEmpty())) {
        UpNextRules.Phase.Loading -> item("issues loading") { Loading() }
        UpNextRules.Phase.Waiting -> item("issues waiting") { StatusLine(stringResource(R.string.android_next_waiting), Palette.Muted) }
        UpNextRules.Phase.Failed ->
            item("issues failed") {
                val problem = source.problem
                val retry = { queues.refresh() }.takeUnless { queues.refreshing || source.loading }
                if (problem != null) Failure(problem, Modifier.padding(4.dp), retry)
                else
                    Column {
                        StatusLine(stringResource(R.string.common_issues_load_failed), Palette.Red)
                        WideButton(stringResource(R.string.common_retry), retry != null) { retry?.invoke() }
                    }
            }
        UpNextRules.Phase.Empty -> item("issues empty") { NoIssues(queues, picks) }
        UpNextRules.Phase.Ready -> {
            problem("issues", source)
            item("issues") { Title(stringResource(R.string.native_ios_upnext_pr_issue_section)) }
            for (group in groups) {
                val expanded = group.id in picks.expanded
                item("issues ${group.id}") { Line(text(group.title), Palette.Muted) }
                // A priority issue is in its own section only, so a key is there once.
                items(group.shown(expanded), key = { "issue ${group.id} ${UpNextRules.key(it)}" }) { item ->
                    IssueRow(item) { queues.open(item) }
                }
                if (group.items.size > group.cap)
                    item("issues ${group.id} more") {
                        TextButton({ picks.onExpand(group.id) }) {
                            Text(
                                if (expanded) stringResource(R.string.upnext_show_less)
                                else stringResource(R.string.upnext_show_all, group.items.size.toString())
                            )
                        }
                    }
            }
        }
    }
}

/** There is nothing, or the operator's filter hides it. */
@Composable
private fun NoIssues(queues: ServerQueues, picks: NextPicks) {
    val stats = queues.upNext.value?.filter
    val hidden = IssueFilterRules.hidden(stats, picks.paths)
    Column(Modifier.padding(4.dp, 24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (hidden == 0L) {
            val repo = picks.repo
            Line(
                if (repo == null) stringResource(R.string.upnext_empty) else stringResource(R.string.upnext_repo_filter_empty, repo),
                Palette.Muted,
            )
        } else {
            Title(stringResource(R.string.upnext_filter_empty_title))
            Line(stringResource(R.string.upnext_filter_empty_body, hidden.toString()))
            for (reason in IssueFilterRules.reasons(stats, picks.paths)) Line("• ${text(reason)}", Palette.Muted)
            if (queues.filter != null) WideButton(stringResource(R.string.upnext_filter_adjust), onClick = picks.onFilter)
        }
    }
}

@Composable
private fun IssueRow(item: UpNextItem, onOpen: () -> Unit) =
    Box(Modifier.clickable(onClick = onOpen)) {
        Card {
            Line("#${item.number} ${item.title}", Palette.Bright)
            IssueFacts(item)
        }
    }

@Composable
fun IssueFacts(item: UpNextItem) {
    Line(
        listOfNotNull(
                item.repoLabel,
                age(item.createdAt),
                item.asOf?.let { stringResource(R.string.upnext_as_of, age(it)) },
                item.epicParent?.let { "${stringResource(R.string.upnext_pill_epic)} #${it.number}" },
            )
            .joinToString(" · "),
        Palette.Muted,
        small = true,
    )
    val tags =
        listOfNotNull(
            stringResource(R.string.upnext_pill_priority).takeIf { item.priority },
            stringResource(R.string.upnext_pill_epic).takeIf { item.kind == UpNextKind.epic },
            IssueFilterRules.forkTag(item)?.let { text(it) },
        )
    val labels = UpNextRules.labels(item)
    if (tags.isNotEmpty()) Line(tags.joinToString(" · "), Palette.Amber, small = true)
    if (labels.isNotEmpty()) Line(labels.joinToString(" · "), Palette.Muted, small = true)
}
