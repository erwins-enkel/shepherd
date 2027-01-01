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
import androidx.compose.material3.Checkbox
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
import java.util.UUID
import run.shepherd.android.R
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextKind
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.queues.From
import run.shepherd.android.queues.HeldRules
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.queues.MergedQueues
import run.shepherd.android.queues.Offer
import run.shepherd.android.queues.QueueSource
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.queues.TrainPlan
import run.shepherd.android.queues.UpNextPrRules
import run.shepherd.android.queues.UpNextRules
import run.shepherd.android.queues.UpNextSort

/** What is picked in Next. */
class NextPicks(
    val repo: String?,
    val sort: UpNextSort,
    /** The groups shown in full. */
    val expanded: Set<String>,
    val onExpand: (String) -> Unit,
    val onSort: () -> Unit,
    /** The filter of one server. */
    val onFilter: (UUID) -> Unit,
    val onOpenSession: (SessionKey) -> Unit,
)

private fun offers(sources: List<QueueSource>) = sources.map { Offer(it, it.queues.recommendations, it.paths) }

/**
 * What could start next on any server: held tasks, pull requests that wait for the operator, and issues
 * (`IOSUpNextView.swift`, `IOSMergedQueueRows.swift`). [sources] are those of the [servers] with the picked repository.
 */
fun LazyListScope.nextView(servers: List<QueueSource>, sources: List<QueueSource>, picks: NextPicks) {
    for (at in servers) {
        val started = at.queues.started
        outcome(at, "next", at.queues.next, more = started != null) {
            if (started != null)
                TextButton({
                    at.queues.started = null
                    picks.onOpenSession(SessionKey(at.server, started))
                }) {
                    Text(stringResource(R.string.ctxmenu_open_session))
                }
        }
    }
    held(servers, sources)
    item("next picks") { Picks(sources, picks) }
    val offers = offers(sources)
    pullRequests(offers, picks)
    issues(offers, picks)
}

private fun LazyListScope.held(servers: List<QueueSource>, sources: List<QueueSource>) {
    val tasks = sources.flatMap { at -> at.queues.held.value.filter { at.shows(it.repoPath) }.map { From(at, it) } }
    for (at in sources) problem(at.key("held"), at.queues.held, at.name)
    if (tasks.isNotEmpty()) item("held title") { Title(stringResource(R.string.topbar_held_title)) }
    for (at in servers) outcome(at, "held", at.queues.holding)
    items(tasks, key = { it.source.key("held ${it.value.id}") }) { HeldTask(it.value, it.source) }
}

@Composable
private fun HeldTask(entry: HeldQueueEntry, source: QueueSource) = Card {
    val queues = source.queues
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
    source.name?.let { ServerName(it) }
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton({ queues.spawn(entry) }, enabled = enabled) { Text(stringResource(R.string.topbar_held_spawn_now)) }
        TextButton({ queues.edit(entry) }, enabled = enabled) { Text(stringResource(R.string.topbar_held_edit)) }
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
private fun Picks(sources: List<QueueSource>, picks: NextPicks) =
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            val sort = stringResource(picks.sort.label)
            Pick("$sort ▾", false, stringResource(R.string.upnext_sort_by, sort), onClick = picks.onSort)
            // Each server keeps a filter of its own.
            for (at in sources) {
                val rules = IssueFilterRules.chips(at.queues.filter ?: continue).size
                fun named(text: String) = listOfNotNull(at.name, text).joinToString(": ")
                Pick(
                    named(
                        if (rules == 0) stringResource(R.string.native_ios_upnext_pr_toolbar_filter_none)
                        else stringResource(R.string.native_ios_upnext_filter_button, rules.toString())
                    ),
                    rules > 0,
                    named(stringResource(R.string.upnext_filter_button_aria, rules.toString())),
                ) {
                    picks.onFilter(at.server)
                }
            }
        }
        val hidden = hidden(sources)
        if (hidden > 0) Line(stringResource(R.string.upnext_filter_hidden_count, hidden.toString()), Palette.Muted, small = true)
        UpNextRules.coldSkipped(sources.map { it.queues.upNext.value })?.let { Line(text(it), Palette.Muted, small = true) }
        for (at in sources)
            if ((at.queues.upNext.value?.failedRepoCount ?: 0) > 0)
                Notice(listOfNotNull(at.name, stringResource(R.string.android_details_missing)).joinToString(": "))
    }

private fun hidden(sources: List<QueueSource>): Long =
    sources.sumOf { IssueFilterRules.hidden(it.queues.upNext.value?.filter, it.paths) }

private fun LazyListScope.pullRequests(offers: List<Offer<QueueSource>>, picks: NextPicks) {
    val groups = MergedQueues.pullRequests(offers, picks.sort)
    if (groups.isEmpty()) return
    item("prs") { Title(stringResource(R.string.native_ios_upnext_pr_section)) }
    for (group in groups) {
        item("prs ${group.band}") {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.weight(1f)) { Line(text(UpNextPrRules.title(group.band)), Palette.Muted) }
                // Without one, each row says what it waits for. A train lands pull requests of one server.
                Column(horizontalAlignment = Alignment.End) {
                    for ((at, prs) in group.prs.groupBy({ it.source }, { it.value }))
                        UpNextPrRules.trainPlan(prs)?.let { TrainButton(at, it) }
                }
            }
        }
        items(group.prs, key = { it.source.key("pr ${UpNextPrRules.key(it.value)}") }) { (at, pr) ->
            PrRow(pr, at.name) { at.queues.open(pr) }
        }
    }
}

@Composable
private fun TrainButton(source: QueueSource, plan: TrainPlan) {
    val queues = source.queues
    val said = listOfNotNull(stringResource(R.string.native_ios_upnext_pr_train_aria), source.name).joinToString()
    TextButton({ queues.askTrain(plan) }, enabled = queues.live && !queues.next.busy) {
        val text = stringResource(R.string.native_ios_upnext_pr_train_button)
        Text(listOfNotNull(text, source.name).joinToString(" · "), Modifier.semantics { contentDescription = said })
    }
}

@Composable
private fun PrRow(pr: UpNextPr, server: String?, onOpen: () -> Unit) {
    val status = UpNextPrRules.status(pr)
    val said =
        stringResource(
            R.string.native_ios_upnext_pr_row_aria,
            pr.number.toString(),
            pr.title,
            status.map { text(it.text) }.joinToString(),
            pr.repoLabel,
        ) + server?.let { ". " + stringResource(R.string.native_ios_server_hint, it) }.orEmpty()
    Box(Modifier.clickable(onClick = onOpen).semantics(mergeDescendants = true) { contentDescription = said }) {
        Card {
            Line("#${pr.number} ${pr.title}", Palette.Bright)
            Line(listOf(pr.repoLabel, "@${pr.author}", age(pr.createdAt)).joinToString(" · "), Palette.Muted, small = true)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                for (token in status) Line("${if (token.dot) "● " else ""}${text(token.text)}", color(token.tint), small = true)
            }
            server?.let { ServerName(it) }
        }
    }
}

private fun LazyListScope.issues(offers: List<Offer<QueueSource>>, picks: NextPicks) {
    val sources = offers.map { it.source }
    val groups = MergedQueues.issues(offers, picks.sort)
    val listed = groups.flatMap { it.items }.mapTo(mutableSetOf()) { it.source }
    val phases =
        sources.map { at ->
            val list = at.queues.upNext
            From(at, UpNextRules.phase(list.value, list.loaded, list.problem != null, at in listed))
        }
    val missing = MergedQueues.missing(phases)
    for ((at, phase) in missing)
        item(at.key("issues $phase")) {
            Column {
                at.name?.let { ServerName(it) }
                NoAnswer(at.queues, phase)
            }
        }
    for (at in listed) problem(at.key("issues"), at.queues.upNext, at.name)
    if (groups.isEmpty()) {
        if (missing.isEmpty()) item("issues empty") { NoIssues(sources, picks) }
        return
    }
    item("issues") { Title(stringResource(R.string.native_ios_upnext_pr_issue_section)) }
    for (group in groups) {
        val expanded = group.id in picks.expanded
        item("issues ${group.id}") { Line(text(group.title), Palette.Muted) }
        // A priority issue is in its own section only, so a key is there once.
        items(group.shown(expanded) { it.source.queues.isSelected(it.value) }, key = { it.source.key("issue ${group.id} ${UpNextRules.key(it.value)}") }) { (at, item) ->
            IssueRow(item, at.name, at.queues.isSelected(item), { at.queues.toggle(item) }) { at.queues.open(item) }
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

/** Why one server's issues aren't there. */
@Composable
private fun NoAnswer(queues: ServerQueues, phase: UpNextRules.Phase) {
    val source = queues.upNext
    when (phase) {
        UpNextRules.Phase.Loading -> Loading()
        UpNextRules.Phase.Waiting -> StatusLine(stringResource(R.string.android_next_waiting), Palette.Muted)
        UpNextRules.Phase.Failed -> {
            val problem = source.problem
            val retry = { queues.refresh() }.takeUnless { queues.refreshing || source.loading }
            if (problem != null) Failure(problem, Modifier.padding(4.dp), retry)
            else {
                StatusLine(stringResource(R.string.common_issues_load_failed), Palette.Red)
                WideButton(stringResource(R.string.common_retry), retry != null) { retry?.invoke() }
            }
        }
        UpNextRules.Phase.Empty,
        UpNextRules.Phase.Ready -> Unit
    }
}

/** There is nothing on any server, or the operator's filters hide it. */
@Composable
private fun NoIssues(sources: List<QueueSource>, picks: NextPicks) {
    val hidden = hidden(sources)
    Column(Modifier.padding(4.dp, 24.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val repo = picks.repo
        if (hidden == 0L)
            Line(
                if (repo == null) stringResource(R.string.upnext_empty) else stringResource(R.string.upnext_repo_filter_empty, repo),
                Palette.Muted,
            )
        else {
            Title(stringResource(R.string.upnext_filter_empty_title))
            Line(stringResource(R.string.upnext_filter_empty_body, hidden.toString()))
            for (reason in IssueFilterRules.reasons(sources.map { it.queues.upNext.value?.filter }, picked = repo != null))
                Line("• ${text(reason)}", Palette.Muted)
            for (at in sources)
                if (at.queues.filter != null && hidden(listOf(at)) > 0)
                    WideButton(listOfNotNull(at.name, stringResource(R.string.upnext_filter_adjust)).joinToString(": ")) {
                        picks.onFilter(at.server)
                    }
        }
    }
}

@Composable
private fun IssueRow(item: UpNextItem, server: String?, selected: Boolean, onSelect: () -> Unit, onOpen: () -> Unit) =
    Row(verticalAlignment = Alignment.CenterVertically) {
        val said = stringResource(R.string.upnext_select_aria, item.number.toString(), item.title)
        Checkbox(selected, { onSelect() }, Modifier.semantics { contentDescription = said })
        Box(Modifier.weight(1f).clickable(onClick = onOpen)) {
            Card {
                Line("#${item.number} ${item.title}", Palette.Bright)
                IssueFacts(item)
                server?.let { ServerName(it) }
            }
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
