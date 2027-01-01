package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.dictation.WritingField
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.task.Commands
import run.shepherd.android.task.IssueFilter
import run.shepherd.android.task.NewTask

/** Links an issue, one of those the operator's saved filter leaves. A `#` in the prompt that opened this goes again. */
@Composable
fun IssueSheet(task: NewTask, field: WritingField, queues: ServerQueues, onDismiss: () -> Unit) {
    LaunchedEffect(task.draft.repo) { task.loadIssues() }
    DisposableEffect(queues) {
        queues.showFilter()
        onDispose { queues.hideFilter() }
    }
    val resources = LocalResources.current
    var view by remember { mutableStateOf(IssueFilter.View()) }
    var filtering by rememberSaveable { mutableStateOf(false) }
    val problem = task.issues.problem
    val listing = task.issues.value
    val filter = queues.filter
    fun pick(issue: Issue) {
        val cursor = field.value.selection.end
        Commands.trigger(field.value.text, cursor)?.takeIf { it.symbol == '#' }?.let {
            field.edit(TextFieldValue(field.value.text.removeRange(it.start, cursor), TextRange(it.start)))
        }
        task.link(issue, resources.getString(R.string.newtask_issue_prompt_template, issue.number.toString(), issue.title))
        onDismiss()
    }
    Searchable(stringResource(R.string.tasktip_issue)) { search ->
        when {
            problem != null -> item("failed") { Failure(problem, Modifier.padding(20.dp), retry = task::loadIssues) }
            task.issuesFailed ->
                item("failed") {
                    Column(Modifier.padding(20.dp)) {
                        StatusLine(stringResource(R.string.common_issues_load_failed), Palette.Red)
                        TextButton(task::loadIssues) { Text(stringResource(R.string.common_retry)) }
                    }
                }
            listing == null || queues.filterLoading -> item("loading") { Loading() }
            listing.issues.isEmpty() ->
                item("none") {
                    Hint(stringResource(if (listing.slug == null) R.string.promptsources_no_github else R.string.android_newtask_no_issues))
                }
            else -> {
                val authors = IssueFilter.authors(listing.issues)
                val labels = IssueFilter.labels(listing.issues, filter)
                // What was chosen may have gone from the list meanwhile.
                val looking = IssueFilter.View(view.author?.takeIf { it in authors }, view.labels.intersect(labels.toSet()))
                val about = task.aboutIssues(filter)
                item("filter") {
                    val rules = IssueFilter.count(filter, about.viewer, looking)
                    Column(Modifier.padding(horizontal = 20.dp)) {
                        if (queues.filterUnread) StatusLine(stringResource(R.string.android_newtask_filter_unread), Palette.Amber)
                        Setting(stringResource(R.string.issue_filter_heading), if (rules == 0) "" else "· $rules", enabled = true) {
                            filtering = !filtering
                        }
                        if (filtering) {
                            LaneOutcome(queues.filtering)
                            filter?.let { SavedRules(it, queues.live && !queues.filtering.busy, queues::filter) }
                            ViewRules(looking, authors, labels) { view = it }
                        }
                    }
                }
                issues(task, IssueFilter.apply(listing.issues, filter, about, looking), about.epics, filter, search, ::pick)
            }
        }
    }
}

private fun LazyListScope.issues(
    task: NewTask,
    left: IssueFilter.Result,
    epics: Set<Long>,
    filter: IssueFilterSettings?,
    search: String,
    onPick: (Issue) -> Unit,
) {
    val wanted = search.trim().removePrefix("#")
    val found = left.issues.filter { it.title.contains(wanted, ignoreCase = true) || it.number.toString().startsWith(wanted) }
    items(found, key = { it.number }) { issue ->
        val epic = stringResource(R.string.upnext_pill_epic).takeIf { issue.number in epics }
        val detail = (listOfNotNull(epic) + issue.labels).joinToString(" · ").ifEmpty { null }
        Choice("#${issue.number} ${issue.title}", detail, issue.number == task.draft.issue?.ref?.number) { onPick(issue) }
    }
    if (found.isEmpty())
        item("none") {
            Hint(stringResource(left.emptiedBy?.let { IssueFilter.reason(it, filter) } ?: R.string.commandbar_no_matches))
        }
}

/** The rules the server keeps. They also decide what could start next. */
@Composable
private fun SavedRules(filter: IssueFilterSettings, enabled: Boolean, onChange: (IssueFilterSettings) -> Unit) {
    Options(stringResource(R.string.upnext_filter_scope_heading)) {
        for ((scope, title) in filterScopes) {
            val name = stringResource(title)
            Pick(name, filter.scope == scope, name, enabled) { onChange(filter.copy(scope = scope)) }
        }
    }
    Options(stringResource(R.string.upnext_filter_forks_heading)) {
        for ((forks, title) in filterForks) {
            val name = stringResource(title)
            Pick(name, filter.forks == forks, name, enabled) { onChange(filter.copy(forks = forks)) }
        }
    }
    CheckRow(filter.hideActive, enabled, { onChange(filter.copy(hideActive = it)) }) { Line(stringResource(R.string.issues_filter_active_label)) }
    CheckRow(filter.hideSubIssues, enabled, { onChange(filter.copy(hideSubIssues = it)) }) {
        Line(stringResource(R.string.issues_filter_subissues_label))
    }
    CheckRow(filter.hideBlocked, enabled, { onChange(filter.copy(hideBlocked = it)) }) { Line(stringResource(R.string.issues_filter_blocked_label)) }
    Line(stringResource(R.string.native_ios_upnext_filter_footer), Palette.Muted, small = true)
}

/** What the operator looks for only now. */
@Composable
private fun ViewRules(view: IssueFilter.View, authors: List<String>, labels: List<String>, onChange: (IssueFilter.View) -> Unit) {
    if (authors.isNotEmpty())
        Options(stringResource(R.string.issues_filter_author_heading)) {
            val all = stringResource(R.string.issues_filter_author_all)
            Pick(all, view.author == null, all) { onChange(view.copy(author = null)) }
            for (author in authors) Pick(author, view.author == author, author) { onChange(view.copy(author = author)) }
        }
    if (labels.isNotEmpty())
        Options(stringResource(R.string.issues_filter_labels_heading)) {
            for (label in labels) {
                val on = label in view.labels
                Pick(label, on, label) { onChange(view.copy(labels = if (on) view.labels - label else view.labels + label)) }
            }
        }
}

@Composable
private fun Options(title: String, choices: @Composable () -> Unit) {
    Text(title, color = Palette.Muted)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) { choices() }
}

/** Puts a command into the prompt. */
@Composable
fun CommandSheet(task: NewTask, field: WritingField, onDismiss: () -> Unit) {
    val current = task.run.provider ?: AgentProvider.claude
    val text = field.value.text
    val cursor = field.value.selection.end
    val provider = Commands.provider(Commands.trigger(text, cursor), current)
    LaunchedEffect(task.draft.repo, provider) { task.loadCommands(provider) }
    val commands = task.commands(provider)
    Searchable("${stringResource(R.string.promptsources_commands_tab)} · ${stringResource(providerLabel(provider))}") { search ->
        val problem = commands.problem
        val all = commands.value
        when {
            problem != null -> item("failed") { Failure(problem, Modifier.padding(20.dp), retry = { task.loadCommands(provider) }) }
            all == null -> item("loading") { Loading() }
            else -> {
                val found = Commands.matches(all, search)
                items(found) { command ->
                    val insertion = Commands.insert(command, text, cursor, current)
                    Choice(command.displayName ?: command.name, command.description.ifEmpty { null }, selected = false, enabled = insertion != null) {
                        insertion?.let {
                            task.insert(it)
                            field.edit(TextFieldValue(it.prompt, TextRange(it.cursor)))
                        }
                        onDismiss()
                    }
                }
                if (found.isEmpty())
                    item("none") {
                        Hint(stringResource(if (all.isEmpty()) R.string.promptsources_no_commands else R.string.commandbar_no_matches))
                    }
            }
        }
    }
}
