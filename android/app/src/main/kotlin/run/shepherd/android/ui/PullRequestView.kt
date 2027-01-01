package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.PullRequestPanel
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.WorkflowJob
import run.shepherd.android.herd.SessionBadges
import run.shepherd.android.herd.words
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.PrPage
import run.shepherd.android.merge.PrStep
import run.shepherd.android.merge.PullRequestRules
import run.shepherd.android.server.ReviewerList

/** The session's pull request (`GitTabView.swift`). It is merged on the card above the tabs. [listed]: what the session list says. */
@Composable
fun PullRequestView(panel: PullRequestPanel, session: Session, listed: GitState?) {
    val page = PullRequestRules.page(session, listed, panel.read)
    if (!PullRequestRules.hasBranch(session)) return Contents(panel, session, page)
    LaunchedEffect(panel, session.branch) { panel.read(session) }
    var pulled by remember { mutableStateOf(false) }
    PullToRefreshBox(
        pulled && panel.reading,
        {
            pulled = true
            panel.read(session)
        },
        Modifier.fillMaxSize(),
    ) {
        Contents(panel, session, page)
    }
}

@Composable
private fun Contents(panel: PullRequestPanel, session: Session, page: PrPage) =
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        if (page.failed) {
            StatusLine(stringResource(R.string.gitrail_status_failed), Palette.Red)
            WideButton(stringResource(R.string.common_retry), !panel.reading) { panel.read(session) }
        }
        if (page.loading) Loading()
        if (page.none) Line(stringResource(R.string.native_detail_git_none), Palette.Muted)
        val git = page.git
        val badge = SessionBadges.pr(git)
        if (git != null && badge != null) {
            Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Title(git.title ?: session.name)
                Line(
                    (listOf(badge.text) + badge.markers.filter { it.id != "ci" && it.id != "review" }.map { it.text })
                        .map { text(it) }
                        .joinToString(" · "),
                    Palette.Muted,
                )
            }
            val open = rememberLinkOpener()
            badge.link?.let { link -> WideButton(text(link.label)) { open(link.url) } }
            git.latestReview?.let { Line("${it.author} · ${text(PullRequestRules.review(it.state))}") }
            Checks(git, open)
        } else if (git != null && !page.none && !page.failed) Line(stringResource(R.string.android_unknown), Palette.Amber)
        Steps(panel)
    }

@Composable
private fun Checks(git: GitState, open: (String) -> Unit) =
    Column {
        Title(text(words(R.string.gitrail_ci_status, PullRequestRules.checks(git.checks))))
        for (job in remember(git.jobs) { PullRequestRules.jobs(git) }) Check(job, open)
    }

@Composable
private fun Check(job: WorkflowJob, open: (String) -> Unit) {
    val url = MergeRowRules.webUrl(job.url)
    val (glyph, color) = look(job.state)
    Row(
        (if (url == null) Modifier.semantics(mergeDescendants = true) {} else Modifier.clickable(role = Role.Button) { open(url) })
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(glyph, Modifier.widthIn(min = 20.dp).clearAndSetSemantics {}, color = color)
        Column(Modifier.weight(1f)) {
            Line(job.name)
            Text(text(PullRequestRules.job(job.state)), color = color, style = MaterialTheme.typography.bodySmall)
        }
        if (url != null) Text("↗", Modifier.clearAndSetSemantics {}, color = Palette.Muted)
    }
}

private fun look(state: ChecksState): Pair<String, Color> =
    when (state) {
        ChecksState.success -> "✓" to Palette.Green
        ChecksState.failure -> "✗" to Palette.Red
        ChecksState.pending -> "◌" to Palette.Amber
        else -> "–" to Palette.Muted
    }

@Composable
private fun Steps(panel: PullRequestPanel) {
    for (step in panel.offered)
        when (step) {
            PrStep.Create -> WideButton(stringResource(R.string.gitrail_create_pr), panel.free, onClick = panel::create)
            PrStep.RequestReview -> {
                WideButton(stringResource(R.string.prreview_title), panel.free && !panel.draft, onClick = panel::askForReview)
                if (panel.draft) Line(stringResource(R.string.prreview_draft), Palette.Muted, small = true)
            }
            PrStep.Ready -> WideButton(stringResource(R.string.prbadge_mark_ready), panel.free) { panel.setDraft(false) }
            PrStep.Draft -> WideButton(stringResource(R.string.prbadge_mark_draft), panel.free) { panel.setDraft(true) }
            PrStep.Close ->
                WideButton(stringResource(R.string.native_detail_close_confirm_action), panel.free, Palette.Red, panel::askToClose)
        }
}

@Composable
fun ClosePrSheet(actions: SessionActions) =
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val panel = actions.panel
        SheetTitle(stringResource(R.string.native_detail_close_confirm_title))
        panel.closing?.let { Line(stringResource(R.string.prbadge_open, it.toString()), Palette.Bright) }
        Line(stringResource(R.string.native_detail_close_confirm_body))
        ActionOutcome(actions)
        WideButton(stringResource(R.string.native_detail_close_confirm_action), panel.canClose, Palette.Red, panel::close)
        WideButton(stringResource(R.string.common_cancel), !actions.busy, Palette.Muted, actions::dismiss)
    }

/** Whom to ask for a review (`PrReviewRequestPopover.svelte`). */
@Composable
fun RequestReviewSheet(actions: SessionActions) {
    val panel = actions.panel
    Column(Modifier.padding(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Column(Modifier.padding(horizontal = 20.dp)) { SheetTitle(stringResource(R.string.prreview_title)) }
        when (val list = panel.reviewers) {
            null ->
                if (panel.reviewersFailed)
                    Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        StatusLine(stringResource(R.string.prreview_load_failed), Palette.Red)
                        WideButton(stringResource(R.string.common_retry), onClick = panel::readReviewers)
                    }
                else Loading()
            is ReviewerList.Refused -> Hint(stringResource(PullRequestPanel.reviewRefusal(list.code)))
            is ReviewerList.Listed -> {
                val candidates = remember(list) { PullRequestRules.candidates(list.options) }
                if (candidates.isEmpty())
                    Hint(stringResource(if (list.options.unavailable) R.string.prreview_unavailable else R.string.prreview_no_candidates))
                LazyColumn(Modifier.weight(1f, fill = false).selectableGroup()) {
                    items(candidates, { it }) { login ->
                        Choice(login, null, login == panel.reviewer, !actions.busy) { panel.pick(login) }
                    }
                }
            }
        }
        Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (panel.draft) Line(stringResource(R.string.prreview_draft), Palette.Amber)
            ActionOutcome(actions)
            WideButton(stringResource(R.string.prreview_title), panel.canRequest, onClick = panel::requestReview)
            WideButton(stringResource(R.string.common_cancel), !actions.busy, Palette.Muted, actions::dismiss)
        }
    }
}
