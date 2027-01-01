package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.DependabotCommandBody.Command
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.queues.BatchStart
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.queues.PrPreview
import run.shepherd.android.queues.QuickStart
import run.shepherd.android.queues.QuickStartRules
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.queues.TrainPlan
import run.shepherd.android.queues.UpNextPrRules
import run.shepherd.android.queues.UpNextSort
import run.shepherd.android.repo.RepoState
import run.shepherd.android.steers.ServerSteers
import run.shepherd.android.steers.title
import run.shepherd.android.task.TaskDraft

/** The issue, the pull request, the merge train or the held task that is open. [onCompose] prepares a task in the New Task form. */
@Composable
fun UpNextSheets(queues: ServerQueues, start: BatchStart, steers: ServerSteers, repos: RepoState<List<Repo>>, onCompose: (TaskDraft) -> Unit) {
    if (queues.issue.item != null) IssueSheet(queues, start, steers, onCompose)
    if (queues.pullRequest.pr != null) PrSheet(queues)
    queues.train?.let { TrainSheet(queues, it) }
    queues.editing?.let { HeldEditSheet(queues, it, repos) }
}

@Composable
fun Scrolling(content: @Composable ColumnScope.() -> Unit) =
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )

@Composable
private fun IssueSheet(queues: ServerQueues, start: BatchStart, steers: ServerSteers, onCompose: (TaskDraft) -> Unit) {
    val preview = queues.issue
    val item = preview.item ?: return
    val open = rememberLinkOpener()
    HeldSheet(queues.next.busy, { if (!queues.next.busy) preview.close() }) {
        Scrolling {
            SheetTitle("#${item.number} ${item.title}")
            IssueFacts(item)
            LaneOutcome(queues.next)
            val free = queues.live && !queues.next.busy
            val batch = mapOf(queues to listOf(item))
            WideButton(stringResource(R.string.upnext_start), free, Palette.Green) { start.request(batch) }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton({ start.request(batch, ask = true) }, enabled = free && BatchStart.asks(batch)) {
                    Text(stringResource(R.string.upnext_start_ellipsis))
                }
                TextButton({ start.request(batch, queue = true) }, enabled = free) { Text(stringResource(R.string.upnext_queue)) }
            }
            QuickStarts(queues, item, free, start::sentAlone)
            val body = preview.body
            IssueSteers(steers, item, free && body != null) {
                queues.startWith(it)
                start.sentAlone()
            }
            // The task carries the issue's text, so it can't be prepared without it.
            val draft = body?.let { issueTask(item.repoPath, IssueRef(item.number, item.url, item.title, it)) }
            WideButton(stringResource(R.string.android_next_compose), draft != null && !queues.next.busy) {
                if (draft != null) onCompose(draft)
            }
            WideButton(stringResource(R.string.native_ios_upnext_pr_open_forge), color = Palette.Muted) { open(item.url) }
            when {
                body != null -> if (body.isNotBlank()) Markdown(body, open)
                preview.failed -> {
                    StatusLine(stringResource(R.string.android_next_issue_unread), Palette.Amber)
                    WideButton(stringResource(R.string.common_retry), onClick = preview::read)
                }
                else -> Loading()
            }
        }
    }
}

/** Starts with everything chosen in the settings. */
@Composable
private fun QuickStarts(queues: ServerQueues, item: UpNextItem, free: Boolean, onSent: () -> Unit) {
    val launch = queues.launch
    val all = QuickStartRules.quickStarts(queues.launching, current = launch.loaded && launch.problem == null, System.currentTimeMillis())
    if (launch.problem != null) StatusLine(stringResource(R.string.android_next_readiness_unread), Palette.Amber)
    if (all.isEmpty()) return
    Title(stringResource(R.string.upnext_quickstart_menu_head))
    for (quick in all) {
        val cli = stringResource(providerLabel(quick.provider))
        val state =
            when (val state = quick.state) {
                QuickStart.State.Ready,
                QuickStart.State.Unread -> null
                QuickStart.State.Blocked -> stringResource(R.string.upnext_quickstart_blocked)
                is QuickStart.State.Held ->
                    state.until?.let { stringResource(R.string.upnext_quickstart_hold, asOf(LocalContext.current, it)) }
                        ?: stringResource(R.string.upnext_quickstart_hold_nodate)
            }
        val parts = listOfNotNull(cli, modelText(quick.choice.model ?: "default", details = false), effortText(quick.choice.effort ?: "default"), state)
        WideButton(parts.joinToString(" · "), free && quick.enabled, Palette.Ink) {
            queues.start(listOf(item), quick.choice)
            onSent()
        }
    }
}

/** Starts the issue with a saved prompt. Its text goes along, so it has to be there. */
@Composable
private fun IssueSteers(steers: ServerSteers, item: UpNextItem, enabled: Boolean, onStart: (ComposeSteer) -> Unit) {
    LaunchedEffect(steers) { steers.load() }
    LoadProblem(steers)
    val all = steers.issueSteers(item)
    if (all.isEmpty()) return
    Title(stringResource(R.string.upnext_preview_menu_steers))
    for (steer in all) WideButton(steer.title, enabled, Palette.Ink) { onStart(steer) }
}

@Composable
private fun TrainSheet(queues: ServerQueues, plan: TrainPlan) {
    val busy = queues.next.busy
    val prompt = stringResource(R.string.prspanel_merge_train_prompt, UpNextPrRules.trainLines(plan))
    HeldSheet(busy, queues::dismissTrain) {
        Scrolling {
            SheetTitle(stringResource(R.string.mergetrain_confirm_title))
            Line(stringResource(R.string.native_ios_upnext_pr_train_confirm_body, plan.prs.size.toString(), plan.repoLabel))
            for (pr in plan.prs) Line("#${pr.number} ${pr.title}", Palette.Bright)
            if (plan.otherRepoCount > 0)
                Line(stringResource(R.string.mergetrain_confirm_other_repos, plan.otherRepoCount.toString()), Palette.Muted, small = true)
            LaneOutcome(queues.next)
            WideButton(stringResource(R.string.mergetrain_confirm_action), queues.live && !busy, Palette.Green) {
                queues.startTrain(prompt)
            }
            WideButton(stringResource(R.string.common_cancel), !busy, Palette.Muted, queues::dismissTrain)
        }
    }
}

@Composable
private fun PrSheet(queues: ServerQueues) {
    val preview = queues.pullRequest
    val pr = preview.pr ?: return
    HeldSheet(queues.next.busy, preview::dismiss) {
        Scrolling {
            val question = preview.question
            if (question == null) PrDetails(queues, pr) else MergeQuestion(queues, pr, question)
        }
    }
}

@Composable
private fun PrDetails(queues: ServerQueues, pr: UpNextPr) {
    val preview = queues.pullRequest
    val open = rememberLinkOpener()
    SheetTitle("#${pr.number} ${pr.title}")
    Line(listOf(pr.repoLabel, "@${pr.author}", age(pr.createdAt)).joinToString(" · "), Palette.Muted, small = true)
    when (preview.check) {
        PrPreview.Check.Running -> Line(stringResource(R.string.upnext_pr_syncing), Palette.Muted)
        PrPreview.Check.Current -> Unit
        PrPreview.Check.AsListed ->
            StatusLine(stringResource(R.string.android_next_pr_as_listed, age(queues.upNext.value?.generatedAt ?: 0)), Palette.Amber)
        PrPreview.Check.Gone -> StatusLine(stringResource(R.string.android_next_pr_gone), Palette.Amber)
        PrPreview.Check.Failed -> {
            StatusLine(stringResource(R.string.android_next_pr_unchecked), Palette.Amber)
            WideButton(stringResource(R.string.android_plan_check_again), !queues.next.busy, onClick = preview::check)
        }
    }
    for (token in listOf(R.string.native_ios_upnext_pr_fact_mergeable to UpNextPrRules.mergeability(pr), R.string.native_ios_upnext_pr_fact_ci to UpNextPrRules.ci(pr)))
        Fact(token.first, text(token.second.text))
    Fact(R.string.native_ios_upnext_pr_fact_review, text(UpNextPrRules.review(pr)))
    UpNextPrRules.target(pr)?.let { Fact(R.string.native_ios_upnext_pr_fact_target, it) }
    pr.closesIssue?.let { Fact(R.string.native_ios_upnext_pr_fact_closes, "#$it") }
    LaneOutcome(queues.next)
    if (preview.check != PrPreview.Check.Gone) {
        UpNextPrRules.mergeLock(pr)?.let { Line(text(it), Palette.Amber) }
        for ((index, action) in UpNextPrRules.actions(pr).withIndex()) PrAction(queues, pr, action, index == 0)
        if (pr.kind == PrKind.dependabot) DependabotCommands(queues.pullRequest, pr)
    }
    WideButton(stringResource(R.string.native_ios_upnext_pr_open_forge), color = Palette.Muted) { open(pr.url) }
    UpNextPrRules.closesUrl(pr)?.let { url -> WideButton("#${pr.closesIssue} ↗", color = Palette.Muted) { open(url) } }
    Title(stringResource(R.string.native_ios_upnext_pr_description))
    val body = preview.body
    when {
        body != null -> if (body.isNotBlank()) Markdown(body, open)
        preview.bodyFailed -> {
            StatusLine(stringResource(R.string.upnext_pr_body_unavailable), Palette.Amber)
            WideButton(stringResource(R.string.common_retry), onClick = preview::readBody)
        }
        else -> Loading()
    }
}

@Composable
private fun PrAction(queues: ServerQueues, pr: UpNextPr, action: UpNextPrAction, first: Boolean) {
    val preview = queues.pullRequest
    val open = rememberLinkOpener()
    val prompt = stringResource(R.string.native_ios_upnext_pr_review_prompt, pr.number.toString(), pr.title, pr.url)
    val (enabled, run) =
        when (action) {
            UpNextPrAction.fix -> preview.free to preview::fix
            UpNextPrAction.merge -> preview.canMerge to preview::ask
            UpNextPrAction.dependabot_rebase -> preview.canRebase to preview::rebase
            UpNextPrAction.review -> preview.free to { queues.review(prompt) }
            UpNextPrAction.approve_on_forge -> true to { open(pr.url) }
            UpNextPrAction.unknown_default_open_api -> return
        }
    WideButton(text(UpNextPrRules.label(action)), enabled, if (first) Palette.Green else Palette.Ink) { run() }
}

/** What Dependabot does with its own pull request when asked, folded away: most are merged or rebased. */
@Composable
private fun DependabotCommands(preview: PrPreview, pr: UpNextPr) {
    val key = UpNextPrRules.key(pr)
    var expanded by rememberSaveable(key) { mutableStateOf(false) }
    var asked by rememberSaveable(key) { mutableStateOf<Pair<Command, String?>?>(null) }
    val said = stringResource(R.string.depcmd_menu_aria, pr.number.toString())
    val state = stringResource(if (expanded) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
    Row(
        Modifier.fillMaxWidth()
            .clickable(role = Role.Button) { expanded = !expanded }
            .clearAndSetSemantics {
                contentDescription = said
                stateDescription = state
                role = Role.Button
                onClick {
                    expanded = !expanded
                    true
                }
            }
            .heightIn(min = 48.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Title("${if (expanded) "▾" else "▸"} ${stringResource(R.string.depcmd_button)}")
    }
    if (expanded) {
        WideButton(stringResource(R.string.depcmd_recreate), preview.free, Palette.Ink) { asked = Command.recreate to null }
        Line(stringResource(R.string.depcmd_recreate_hint), Palette.Muted, small = true)
        Title(stringResource(R.string.depcmd_ignore_head))
        val body = preview.body
        val targets = remember(body) { body?.let(UpNextPrRules::ignoreTargets) }
        when {
            targets.isNullOrEmpty() && (targets != null || preview.bodyFailed) ->
                StatusLine(stringResource(R.string.depcmd_unavailable), Palette.Amber)
            targets == null -> Line(stringResource(R.string.depcmd_loading), Palette.Muted)
            else -> for (target in targets) IgnoreRow(target, preview.free) { asked = it to target }
        }
    }
    asked?.let { (command, dependency) ->
        Confirmation(
            text(UpNextPrRules.confirmTitle(pr, command, dependency)),
            text(UpNextPrRules.confirmBody(pr, command, dependency)),
            stringResource(if (command == Command.recreate) R.string.depcmd_confirm_recreate else R.string.depcmd_confirm_ignore),
            Palette.Amber,
            { asked = null },
        ) {
            preview.command(command, dependency)
        }
    }
}

/** [target] is a dependency, or null for the one update there is. */
@Composable
private fun IgnoreRow(target: String?, enabled: Boolean, onPick: (Command) -> Unit) =
    Column {
        val name = target ?: stringResource(R.string.depcmd_this_update)
        Line(name)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            for (command in UpNextPrRules.ignores) {
                val level = text(UpNextPrRules.level(command))
                val said = stringResource(R.string.depcmd_ignore_aria, level, name)
                TextButton({ onPick(command) }, enabled = enabled) {
                    Text(level.replaceFirstChar(Char::uppercase), Modifier.semantics { contentDescription = said })
                }
            }
        }
    }

@Composable
private fun MergeQuestion(queues: ServerQueues, pr: UpNextPr, question: PrPreview.Question) {
    val preview = queues.pullRequest
    val busy = queues.next.busy
    val number = pr.number.toString()
    val unknown = stringResource(R.string.mergeconfirm_value_unknown)
    SheetTitle(stringResource(if (question.takeover) R.string.mergeconfirm_title_takeover else R.string.mergeconfirm_title, number))
    for (notice in MergeConfirmations.notices(question.gate)) Line(text(notice), Palette.Amber)
    Fact(R.string.mergeconfirm_field_repo, pr.repoLabel)
    Fact(R.string.mergeconfirm_field_pr, "#$number ${pr.title}")
    Fact(R.string.mergeconfirm_field_target, question.baseRefName ?: unknown)
    Fact(R.string.native_ios_actions_revision, question.headSha?.take(7) ?: unknown)
    MergeMethods(preview, pr, !busy)
    Guard(stringResource(R.string.native_merge_delete_branch), preview.deleteBranch, false, !busy) { preview.deleteBranch = it }
    LaneOutcome(queues.next)
    val other = preview.method?.takeIf { UpNextPrRules.replacedMethod(pr, it) != null }
    WideButton(
        when {
            busy -> stringResource(R.string.mergeconfirm_progress, number)
            question.takeover -> stringResource(R.string.mergeconfirm_confirm_takeover)
            other != null -> stringResource(R.string.mergeconfirm_confirm_method, other.value)
            else -> stringResource(R.string.mergeconfirm_confirm)
        },
        preview.canConfirm,
        if (question.takeover) Palette.Amber else Palette.Green,
        preview::confirm,
    )
    WideButton(stringResource(R.string.common_cancel), !busy, Palette.Muted, preview::withdraw)
}

private val methodHints =
    listOf(
        MergeMethod.squash to R.string.mergemethod_hint_squash,
        MergeMethod.rebase to R.string.mergemethod_hint_rebase,
        MergeMethod.merge to R.string.mergemethod_hint_merge,
    )

/** A method the repository turned off stays in the list, so that it says why it is missing. */
@Composable
private fun MergeMethods(preview: PrPreview, pr: UpNextPr, enabled: Boolean) {
    val allowed = UpNextPrRules.methods(pr)
    val default = pr.mergeMethod
    if (allowed.isEmpty()) {
        if (default != null) Fact(R.string.mergeconfirm_field_method, default.value)
        return
    }
    Line(stringResource(R.string.mergeconfirm_field_method), Palette.Muted, small = true)
    Column(Modifier.selectableGroup()) {
        if (default == null)
            Method(stringResource(R.string.native_ios_actions_server_default), preview.method == null, enabled) {
                preview.method = null
            }
        for ((method, hint) in methodHints) {
            val on = method in allowed
            Method(
                if (method == default) "${method.value} · ${stringResource(R.string.mergemethod_default)}" else method.value,
                (preview.method ?: default) == method,
                enabled && on,
                stringResource(if (on) hint else R.string.mergemethod_hint_off),
            ) {
                preview.method = method.takeIf { it != default }
            }
        }
    }
    UpNextPrRules.replacedMethod(pr, preview.method)?.let {
        Line(stringResource(R.string.mergeconfirm_method_instead, it.value), Palette.Amber, small = true)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UpNextSortSheet(picked: UpNextSort, onPick: (UpNextSort) -> Unit, onDismiss: () -> Unit) =
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        Column(Modifier.padding(bottom = 20.dp)) {
            Heading(stringResource(R.string.upnext_sort_aria))
            for (sort in UpNextSort.entries) Choice(stringResource(sort.label), null, sort == picked) { onPick(sort) }
        }
    }

val filterScopes =
    listOf(
        Triple(Scope.all, R.string.upnext_filter_scope_all, R.string.upnext_filter_scope_all_desc),
        Triple(
            Scope.mine_unassigned,
            R.string.upnext_filter_scope_mine_unassigned,
            R.string.upnext_filter_scope_mine_unassigned_desc,
        ),
        Triple(Scope.mine, R.string.upnext_filter_scope_mine, R.string.upnext_filter_scope_mine_desc),
    )

val filterForks =
    listOf(
        Triple(Forks.all, R.string.upnext_filter_forks_all, R.string.upnext_filter_forks_all_desc),
        Triple(Forks.own, R.string.upnext_filter_forks_own, R.string.upnext_filter_forks_own_desc),
        Triple(Forks.hide, R.string.upnext_filter_forks_hide, R.string.upnext_filter_forks_hide_desc),
    )

/** The operator's own filter, kept by the server (`IOSUpNextFilterSheet.swift`). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UpNextFilterSheet(
    queues: ServerQueues,
    filter: IssueFilterSettings,
    repos: RepoState<List<Repo>>,
    onDismiss: () -> Unit,
) {
    // Labels hidden while this is open stay in the list, so that they can be shown again.
    var seen by rememberSaveable { mutableStateOf(filter.hiddenLabels) }
    var excepting by rememberSaveable { mutableStateOf(false) }
    val counts = queues.upNext.value?.filter?.optionCounts
    fun name(text: String, count: Long?) = if (count == null) text else "$text · $count"
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 20.dp)) {
            Heading(stringResource(R.string.upnext_filter_title))
            Column(Modifier.padding(horizontal = 20.dp)) {
                Line(stringResource(R.string.native_ios_upnext_filter_footer), Palette.Muted, small = true)
                LaneOutcome(queues.filtering)
            }
            Heading(stringResource(R.string.upnext_filter_scope_heading))
            for ((scope, title, detail) in filterScopes)
                Choice(name(stringResource(title), counts?.scope?.get(scope.value)), stringResource(detail), filter.scope == scope) {
                    queues.filter(filter.copy(scope = scope))
                }
            Heading(stringResource(R.string.upnext_filter_forks_heading))
            for ((rule, title, detail) in filterForks)
                Choice(name(stringResource(title), counts?.forks?.get(rule.value)), stringResource(detail), filter.forks == rule) {
                    queues.filter(filter.copy(forks = rule))
                }
            val inQueue = IssueFilterRules.forkRepos(queues.upNext.value)
            if (inQueue.isNotEmpty()) Hint(stringResource(R.string.upnext_filter_forks_repos, inQueue.joinToString()))
            Heading(stringResource(R.string.upnext_filter_labels_heading))
            val labels = IssueFilterRules.labelOptions(queues.upNext.value, (filter.hiddenLabels + seen).distinct())
            if (labels.isEmpty()) Hint(stringResource(R.string.upnext_filter_labels_none))
            Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                val enabled = queues.live && !queues.filtering.busy
                for (label in labels)
                    CheckRow(
                        IssueFilterRules.hides(filter, label),
                        enabled,
                        {
                            seen = (seen + label).distinct()
                            queues.filter(IssueFilterRules.toggled(filter, label))
                        },
                    ) {
                        Line(label)
                    }
                // A server without them would refuse one.
                if (filter.repoOverrides != null)
                    WideButton(stringResource(R.string.upnext_filter_repo_overrides), color = Palette.Ink) { excepting = true }
                WideButton(stringResource(R.string.upnext_filter_reset), enabled, Palette.Muted) {
                    queues.filter(IssueFilterRules.reset(filter))
                }
                WideButton(stringResource(R.string.native_ios_upnext_filter_done), onClick = onDismiss)
            }
        }
    }
    if (excepting) RepoOverridesSheet(queues, repos) { excepting = false }
}
