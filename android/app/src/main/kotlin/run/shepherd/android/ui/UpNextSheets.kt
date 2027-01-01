package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.UpNextPr
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.queues.IssueFilterRules
import run.shepherd.android.queues.PrPreview
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.queues.UpNextPrRules
import run.shepherd.android.queues.UpNextSort
import run.shepherd.android.task.LinkedIssue
import run.shepherd.android.task.TaskDraft

/** The issue or the pull request that is open. [onCompose] prepares a task in the New Task form. */
@Composable
fun UpNextSheets(queues: ServerQueues, onCompose: (TaskDraft) -> Unit) {
    if (queues.issue.item != null) IssueSheet(queues, onCompose)
    if (queues.pullRequest.pr != null) PrSheet(queues, onCompose)
}

@Composable
private fun Scrolling(content: @Composable ColumnScope.() -> Unit) =
    Column(
        Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )

@Composable
private fun IssueSheet(queues: ServerQueues, onCompose: (TaskDraft) -> Unit) {
    val preview = queues.issue
    val item = preview.item ?: return
    val open = rememberLinkOpener()
    HeldSheet(queues.next.busy, { if (!queues.next.busy) preview.close() }) {
        Scrolling {
            SheetTitle("#${item.number} ${item.title}")
            IssueFacts(item)
            LaneOutcome(queues.next)
            WideButton(stringResource(R.string.upnext_start), queues.live && !queues.next.busy, Palette.Green) { queues.start(item) }
            val body = preview.body
            val prompt = stringResource(R.string.newtask_issue_prompt_template, item.number.toString(), item.title)
            // The task carries the issue's text, so it can't be prepared without it.
            WideButton(stringResource(R.string.android_next_compose), body != null && !queues.next.busy) {
                if (body != null)
                    onCompose(
                        TaskDraft(
                            prompt = prompt,
                            repo = item.repoPath,
                            issue = LinkedIssue(IssueRef(item.number, item.url, item.title, body), prompt),
                        )
                    )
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

@Composable
private fun PrSheet(queues: ServerQueues, onCompose: (TaskDraft) -> Unit) {
    val preview = queues.pullRequest
    val pr = preview.pr ?: return
    HeldSheet(queues.next.busy, preview::dismiss) {
        Scrolling {
            val question = preview.question
            if (question == null) PrDetails(queues, pr, onCompose) else MergeQuestion(queues, pr, question)
        }
    }
}

@Composable
private fun PrDetails(queues: ServerQueues, pr: UpNextPr, onCompose: (TaskDraft) -> Unit) {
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
        for ((index, action) in UpNextPrRules.actions(pr).withIndex()) PrAction(queues, pr, action, index == 0, onCompose)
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
private fun PrAction(
    queues: ServerQueues,
    pr: UpNextPr,
    action: UpNextPrAction,
    first: Boolean,
    onCompose: (TaskDraft) -> Unit,
) {
    val preview = queues.pullRequest
    val open = rememberLinkOpener()
    val prompt = stringResource(R.string.native_ios_upnext_pr_review_prompt, pr.number.toString(), pr.title, pr.url)
    val (enabled, run) =
        when (action) {
            UpNextPrAction.fix -> preview.free to preview::fix
            UpNextPrAction.merge -> preview.canMerge to preview::ask
            UpNextPrAction.dependabot_rebase -> preview.canRebase to preview::rebase
            UpNextPrAction.review ->
                preview.free to
                    {
                        onCompose(TaskDraft(prompt = prompt, repo = pr.repoPath, baseBranch = pr.baseRefName, planGate = false))
                    }
            UpNextPrAction.approve_on_forge -> true to { open(pr.url) }
            UpNextPrAction.unknown_default_open_api -> return
        }
    WideButton(text(UpNextPrRules.label(action)), enabled, if (first) Palette.Green else Palette.Ink) { run() }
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
    Line(stringResource(R.string.mergeconfirm_field_method), Palette.Muted, small = true)
    Column(Modifier.selectableGroup()) {
        val default = stringResource(R.string.native_ios_actions_server_default)
        val name = pr.mergeMethod?.let { "$default · ${it.value}" } ?: default
        Method(name, preview.method == null, !busy) { preview.method = null }
        for (method in UpNextPrRules.methods(pr)) Method(method.value, preview.method == method, !busy) { preview.method = method }
    }
    Guard(stringResource(R.string.native_merge_delete_branch), preview.deleteBranch, false, !busy) { preview.deleteBranch = it }
    LaneOutcome(queues.next)
    WideButton(
        stringResource(
            when {
                busy -> R.string.mergeconfirm_progress
                question.takeover -> R.string.mergeconfirm_confirm_takeover
                else -> R.string.mergeconfirm_confirm
            },
            number,
        ),
        preview.canConfirm,
        if (question.takeover) Palette.Amber else Palette.Green,
        preview::confirm,
    )
    WideButton(stringResource(R.string.common_cancel), !busy, Palette.Muted, preview::withdraw)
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

private val scopes =
    listOf(
        Triple(Scope.all, R.string.upnext_filter_scope_all, R.string.upnext_filter_scope_all_desc),
        Triple(
            Scope.mine_unassigned,
            R.string.upnext_filter_scope_mine_unassigned,
            R.string.upnext_filter_scope_mine_unassigned_desc,
        ),
        Triple(Scope.mine, R.string.upnext_filter_scope_mine, R.string.upnext_filter_scope_mine_desc),
    )

private val forks =
    listOf(
        Triple(Forks.all, R.string.upnext_filter_forks_all, R.string.upnext_filter_forks_all_desc),
        Triple(Forks.own, R.string.upnext_filter_forks_own, R.string.upnext_filter_forks_own_desc),
        Triple(Forks.hide, R.string.upnext_filter_forks_hide, R.string.upnext_filter_forks_hide_desc),
    )

/** The operator's own filter, kept by the server (`IOSUpNextFilterSheet.swift`). */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun UpNextFilterSheet(queues: ServerQueues, filter: IssueFilterSettings, onDismiss: () -> Unit) {
    // Labels hidden while this is open stay in the list, so that they can be shown again.
    var seen by rememberSaveable { mutableStateOf(filter.hiddenLabels) }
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
            for ((scope, title, detail) in scopes)
                Choice(name(stringResource(title), counts?.scope?.get(scope.value)), stringResource(detail), filter.scope == scope) {
                    queues.filter(filter.copy(scope = scope))
                }
            Heading(stringResource(R.string.upnext_filter_forks_heading))
            for ((rule, title, detail) in forks)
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
                WideButton(stringResource(R.string.upnext_filter_reset), enabled, Palette.Muted) {
                    queues.filter(IssueFilterRules.reset(filter))
                }
                WideButton(stringResource(R.string.native_ios_upnext_filter_done), onClick = onDismiss)
            }
        }
    }
}
