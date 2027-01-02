package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.epics.CompletedEpics
import run.shepherd.android.epics.EpicHelp
import run.shepherd.android.epics.EpicOutcome
import run.shepherd.android.epics.LandingCard
import run.shepherd.android.epics.LandingTurn
import run.shepherd.android.epics.issueUrl
import run.shepherd.android.epics.key
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.machines.Explanation
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.LandingAction

/** What the rows of finished epics need. */
class LandingRows(
    val epics: CompletedEpics,
    val feed: FeedState,
    /** Those of the repository that is picked; none means all. */
    val paths: Set<String>,
    val now: Long,
    /** The operator's choice; null opens the band while something waits. */
    val unfolded: Boolean?,
    val onUnfold: (Boolean) -> Unit,
    val succeededFolded: Boolean,
    val onFoldSucceeded: (Boolean) -> Unit,
    val onExplain: (Explanation) -> Unit,
    val onOpenSession: (String) -> Unit,
)

/** The epics to land, and below them those whose success the operator hasn't confirmed (`IOSCompletedEpicViews.swift`). [server] is its name when there are several. */
fun LazyListScope.landingBand(rows: LandingRows, server: String?) {
    val all = rows.feed.herd.completedEpics
    if (all == null) {
        // Nothing read is not nothing to land.
        if (rows.feed.live) item("landing failed") { Notice(named(server, stringResource(R.string.native_epics_load_failed))) }
        return
    }
    val (succeeded, open) = all.filter { rows.paths.isEmpty() || it.repoPath in rows.paths }.partition(EpicOutcome::succeeded)
    val landing = rows.epics.landing
    if (open.isNotEmpty()) {
        val waiting = LandingCard.waiting(open, landing)
        val unfolded = rows.unfolded ?: (waiting > 0)
        item("landing") {
            BandTitle(
                named(server, stringResource(R.string.integrated_epics_band_title, open.size.toString())),
                stringResource(R.string.integrated_epics_band_summary),
                unfolded,
                if (waiting > 0) text(LandingCard.waitingText(waiting)) else null,
                { rows.onUnfold(!unfolded) },
            ) {
                rows.onExplain(EpicHelp.landing)
            }
        }
        if (unfolded)
            items(LandingCard.sorted(open, landing), key = { "landing ${it.repoPath}#${it.parentIssueNumber}" }) { LandingRow(it, rows) }
    }
    if (succeeded.isEmpty()) return
    item("succeeded") {
        BandTitle(
            named(server, stringResource(R.string.succeeded_epics_band_title, succeeded.size.toString())),
            stringResource(R.string.succeeded_epics_band_summary),
            !rows.succeededFolded,
            waiting = null,
            { rows.onFoldSucceeded(!rows.succeededFolded) },
        ) {
            rows.onExplain(EpicHelp.succeeded)
        }
    }
    if (rows.succeededFolded) return
    items(EpicOutcome.sorted(succeeded), key = { "succeeded ${it.repoPath}#${it.parentIssueNumber}" }) {
        OutcomeRow(it, rows.epics, rows.feed.live, rows.now)
    }
}

private fun named(server: String?, title: String) = listOfNotNull(server, title).joinToString(" · ")

@Composable
private fun BandTitle(
    title: String,
    summary: String,
    unfolded: Boolean,
    waiting: String?,
    onToggle: () -> Unit,
    onExplain: () -> Unit,
) = Column {
    val state = stringResource(if (unfolded) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
    Column(
        Modifier.fillMaxWidth()
            .clickable(onClick = onToggle)
            .semantics(mergeDescendants = true) {
                heading()
                stateDescription = state
            }
            .heightIn(min = 48.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Line("${if (unfolded) "▾" else "▸"} $title", Palette.Bright)
            waiting?.let { Label(it, Palette.Bright) }
        }
        if (unfolded) Line(summary, Palette.Muted, small = true)
    }
    if (unfolded) {
        // Both bands have one.
        val about = "${stringResource(R.string.integrated_epics_how)}: $title"
        TextButton(onExplain) { Text(stringResource(R.string.integrated_epics_how), Modifier.semantics { contentDescription = about }) }
    }
}

private fun turnColor(turn: LandingTurn): Color =
    when (turn) {
        LandingTurn.Ready -> Palette.Green
        LandingTurn.Operator -> Palette.Bright
        LandingTurn.Nobody,
        LandingTurn.Done -> Palette.Muted
    }

@Composable
private fun LandingRow(epic: CompletedEpic, rows: LandingRows) {
    val card = LandingCard(epic, rows.now, epic.key in rows.epics.landing)
    val turn = card.status.turn
    val color = turnColor(turn)
    var chosen by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val unfolded = chosen ?: turn.waits
    var asking by rememberSaveable { mutableStateOf(false) }
    Card(if (turn.waits) color else Palette.Line) {
        Folding(unfolded, { chosen = !unfolded }) {
            Label(
                listOf(
                        stringResource(R.string.integrated_epics_identity, epic.parentIssueNumber.toString()),
                        HerdPartition.repoName(epic.repoPath),
                        text(card.finished),
                    )
                    .joinToString(" · ")
            )
            Line(card.title, Palette.Bright)
            Label(stringResource(turn.label), color)
            if (!unfolded) Line(text(card.summary), small = true)
            for (flag in card.flags) Label("⚠ ${text(flag)}", Palette.Ink)
        }
        Working(rows.epics, epic)
        if (!unfolded) return@Card
        Title(text(card.heading))
        Line(text(card.body))
        val open = rememberLinkOpener()
        for (button in card.buttons) {
            val target = button.target
            val enabled = target !is LandingCard.Target.Act || (rows.feed.live && !rows.epics.busy(epic.key))
            WideButton(text(button.label), enabled, if (button.main) color else Palette.Muted) {
                when (target) {
                    is LandingCard.Target.Act ->
                        if (target.action == LandingAction.Land) asking = true else rows.epics.settle(epic, target.action)
                    is LandingCard.Target.Link -> open(target.url)
                    is LandingCard.Target.OpenSession -> rows.onOpenSession(target.id)
                }
            }
        }
        card.locked?.let { Line("${stringResource(R.string.integrated_epics_land)}: ${text(it)}", Palette.Muted, small = true) }
        for (note in card.notes) Line(text(note), Palette.Muted, small = true)
        Title(stringResource(R.string.integrated_epics_path_heading))
        for (step in card.steps) LandingStep(step)
        LandedChildren(card, open)
    }
    val question = card.question
    if (asking && question != null)
        Confirmation(
            text(question.title),
            listOfNotNull(question.body, question.warning).map { text(it) }.joinToString("\n\n"),
            stringResource(R.string.integrated_epics_land_confirm),
            { asking = false },
        ) {
            rows.epics.settle(epic, LandingAction.Land)
        }
}

@Composable
private fun Folding(unfolded: Boolean, onToggle: () -> Unit, content: @Composable () -> Unit) {
    val state = stringResource(if (unfolded) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
    Column(
        Modifier.fillMaxWidth()
            .clickable(onClick = onToggle)
            .semantics(mergeDescendants = true) { stateDescription = state }
            .heightIn(min = 48.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        content()
    }
}

/** That something is being sent for [epic], and what became of the last thing. */
@Composable
private fun Working(epics: CompletedEpics, epic: CompletedEpic) {
    if (epics.busy(epic.key)) LinearProgressIndicator(Modifier.fillMaxWidth())
    epics.feedback(epic.key)?.let { FeedbackLine(it, { epics.clearFeedback(epic.key) }, Palette.Ink) }
}

@Composable
private fun LandingStep(step: LandingCard.Step) {
    val (sign, color) =
        when (step.marker) {
            LandingCard.Marker.Done -> "✓" to Palette.Muted
            LandingCard.Marker.Running -> "●" to Palette.Amber
            LandingCard.Marker.Failed -> "✗" to Palette.Red
            LandingCard.Marker.Warning -> "⚠" to Palette.Ink
            LandingCard.Marker.Ready -> "●" to Palette.Green
            LandingCard.Marker.Open -> "○" to Palette.Muted
        }
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Line(listOf("$sign ${text(step.label)}", text(step.value)).filter { it.isNotEmpty() }.joinToString(" · "), color, small = true)
        step.detail?.let { Line(text(it), Palette.Muted, small = true) }
    }
}

@Composable
private fun LandedChildren(card: LandingCard, open: (String) -> Unit) {
    var unfolded by rememberSaveable { mutableStateOf(false) }
    Folding(unfolded, { unfolded = !unfolded }) { Line("${if (unfolded) "▾" else "▸"} ${text(card.childrenHeading)}", Palette.Muted) }
    if (unfolded)
        for (child in card.children)
            LinkedLine(listOfNotNull(text(child.ref), child.title, text(child.note)).joinToString(" · "), child.url, open)
}

@Composable
private fun LinkedLine(text: String, url: String?, open: (String) -> Unit) =
    Column(
        (if (url == null) Modifier else Modifier.clickable { open(url) }).fillMaxWidth().heightIn(min = 48.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Line(text, if (url == null) Palette.Muted else Palette.Ink, small = true)
    }

/** One epic that is over (`IOSEpicOutcomeViews.swift`). */
@Composable
private fun OutcomeRow(epic: CompletedEpic, epics: CompletedEpics, live: Boolean, now: Long) {
    val context = LocalContext.current
    val row = EpicOutcome(epic, now) { asOf(context, it) }
    val open = rememberLinkOpener()
    var unfolded by rememberSaveable { mutableStateOf(false) }
    Card(if (row.confirm != null) Palette.Green else Palette.Line) {
        Folding(unfolded, { unfolded = !unfolded }) {
            Label(
                listOfNotNull(
                        stringResource(R.string.integrated_epics_identity, epic.parentIssueNumber.toString()),
                        HerdPartition.repoName(epic.repoPath),
                        row.ago?.let { text(it) },
                    )
                    .joinToString(" · ")
            )
            Line(epic.parentTitle, Palette.Bright)
            Label(text(row.chip), if (row.succeeded) Palette.Green else Palette.Ink)
            Line(text(row.summary), small = true)
        }
        Working(epics, epic)
        row.warning?.let { Line("⚠ ${text(it)}", Palette.Ink, small = true) }
        row.confirm?.let { action ->
            WideButton(text(row.confirmLabel), live && !epics.busy(epic.key), Palette.Green) { epics.settle(epic, action) }
            Line(stringResource(R.string.succeeded_epics_ack_hint), Palette.Muted, small = true)
        }
        if (!unfolded) return@Card
        for ((label, value) in row.facts) Line("${text(label)}: ${text(value)}", Palette.Muted, small = true)
        epic.issueUrl?.let { url -> WideButton(stringResource(R.string.integrated_epics_open_issue), color = Palette.Muted) { open(url) } }
        row.landingUrl?.let { url -> WideButton(stringResource(R.string.integrated_epics_open_pr), color = Palette.Muted) { open(url) } }
        Line(text(row.childrenHeading), Palette.Muted)
        for (child in row.children)
            LinkedLine(
                listOfNotNull("#${child.number}", child.title, text(child.note)).joinToString(" · "),
                child.prUrl ?: child.issueUrl,
                open,
            )
    }
}

/** The epics that are over, the last one first. */
fun LazyListScope.epicHistory(epics: CompletedEpics, repo: String?, paths: Set<String>, live: Boolean, now: Long) {
    val rows = EpicOutcome.sorted(epics.history.value).filter { paths.isEmpty() || it.repoPath in paths }
    rows(
        "epics",
        epics.history,
        rows.isEmpty(),
        { repo?.let { stringResource(R.string.herd_repo_filter_empty, it) } ?: stringResource(R.string.epic_history_empty) },
    ) {
        items(rows, key = { "epic ${it.repoPath}#${it.parentIssueNumber}" }) { OutcomeRow(it, epics, live, now) }
    }
}
