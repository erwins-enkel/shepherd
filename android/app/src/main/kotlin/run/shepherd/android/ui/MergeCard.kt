package run.shepherd.android.ui

import android.text.format.DateFormat
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.util.Date
import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.actions.MergeConfirmations
import run.shepherd.android.actions.PrFollowUp
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.AutoMergeWait
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.herd.ClaudeShip
import run.shepherd.android.merge.ArtifactRules
import run.shepherd.android.merge.ManualSteps
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.NextAction
import run.shepherd.android.merge.NextStep
import run.shepherd.android.merge.ReviewComments

/** The session's pull request and what to do about it, or else what the session published. */
@Composable
fun PullRequestBar(actions: SessionActions, at: PrSituation, onShow: (call: String?) -> Unit) {
    val git = at.git
    val artifacts = ArtifactRules.shown(at.session.artifacts)
    if (git != null && MergeRowRules.visible(git)) MergeCard(actions, at, git, onShow)
    else if (artifacts.isNotEmpty()) ArtifactCard(artifacts, at.writable && !actions.busy, actions.followUp::hideArtifacts, onShow)
}

/** The iPhone app's `IOSMergeCard`: where the pull request stands, why it can't be merged, and one thing to do. */
@Composable
private fun MergeCard(actions: SessionActions, at: PrSituation, git: GitState, onShow: (call: String?) -> Unit) {
    // Nothing announces a changed rule. What PR Steward takes over matters with each push.
    val watched = git.headSha.takeIf { ClaudeShip.signal(git)?.stewardWatching == true }
    LaunchedEffect(actions, watched) { actions.loadRepo() }
    val kind = at.kind(git)
    val step = actions.followUp.nextStep(at, actions.autopilot?.on == true) ?: return
    // Long lists scroll here instead of taking the conversation's place.
    val window = LocalWindowInfo.current.containerSize.height
    val limit = with(LocalDensity.current) { (window * 0.45f).toDp() }
    val edge = if (kind == MergeKind.Ready) Palette.Green else Palette.Line
    Column(
        Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
            .fillMaxWidth()
            .border(1.dp, edge, MaterialTheme.shapes.small)
            .background(Palette.Panel, MaterialTheme.shapes.small)
            .heightIn(max = limit)
            .verticalScroll(rememberScrollState())
    ) {
        Row(Modifier.padding(start = 12.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Summary(at, git, kind, Modifier.weight(1f))
            MoreMenu(actions, at, git, kind, step, onShow)
        }
        ClaudeShipRow(git, ClaudeShip.deferring(git, actions.stewardDefers))
        at.hold?.let { Box(Modifier.padding(horizontal = 12.dp)) { Line(text(it.text), color(it.tint), small = true) } }
        MainAction(actions, at, git, kind, step)
        at.signOff?.let { SignOff(it, actions, at.writable) }
        StepsDue(actions, at)
        at.owed?.let { OwedSteps(it, actions.followUp, at.writable && !actions.busy) }
        if (at.comments.isNotEmpty()) CommentsRow(at.comments.size, !actions.busy, actions.followUp::openComments)
        if (!at.complete)
            Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
                Line(stringResource(R.string.android_merge_details_missing), Palette.Amber, small = true)
            }
    }
}

@Composable
private fun Summary(at: PrSituation, git: GitState, kind: MergeKind, modifier: Modifier) =
    Column(modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            text(MergeRowRules.label(kind, at.base)),
            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            color = kindColor(kind),
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.labelLarge,
        )
        Text(
            "#${git.number} ${git.title ?: at.session.name}",
            color = Palette.Bright,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodyMedium,
        )
        val time = DateFormat.getTimeFormat(LocalContext.current)
        val facts =
            MergeRowRules.facts(git, at.verdict, at.reviewing, at.base) { time.format(Date(it)) }
                .map { it.tone.glyph to text(it.text) }
        if (facts.isNotEmpty())
            Text(
                facts.joinToString(" · ") { (glyph, text) -> "$glyph $text" },
                Modifier.semantics { contentDescription = facts.joinToString { it.second } },
                color = Palette.Muted,
                style = MaterialTheme.typography.bodySmall,
            )
    }

/** That Claude Ship works on the pull request too. A tap says what it does. */
@Composable
private fun ClaudeShipRow(git: GitState, deferring: Boolean) {
    val signal = ClaudeShip.signal(git) ?: return
    val badge = ClaudeShip.badge(git, deferring) ?: return
    val explanation = ClaudeShip.explanation(signal, deferring)
    var explained by rememberSaveable { mutableStateOf(false) }
    Text(
        "${text(badge.text)} ⓘ",
        Modifier.fillMaxWidth()
            .clickable(
                onClickLabel = stringResource(R.string.newtask_info_aria, text(explanation.title)),
                role = Role.Button,
            ) {
                explained = true
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp)
            .wrapContentHeight(Alignment.CenterVertically),
        color = color(badge.tint),
        style = MaterialTheme.typography.bodySmall,
    )
    if (explained) ExplanationSheet(explanation) { explained = false }
}

private fun kindColor(kind: MergeKind): Color =
    when (kind) {
        MergeKind.Ready -> Palette.Green
        MergeKind.Merging,
        MergeKind.CiRunning,
        MergeKind.NoChecks,
        MergeKind.Reviewing -> Palette.Amber
        MergeKind.CiFailed,
        MergeKind.ReviewFailed -> Palette.Red
        else -> Palette.Ink
    }

/** Only a pull request that could be merged asks for the session to be marked ready first. */
private fun asksForReady(actions: SessionActions, at: PrSituation, kind: MergeKind): Boolean =
    kind == MergeKind.Ready && !at.session.readyToMerge && offersReady(actions)

private fun offersReady(actions: SessionActions): Boolean =
    actions.situation?.let { SessionAction.Ready in ActionRules.offered(it) } == true

@Composable
private fun MainAction(actions: SessionActions, at: PrSituation, git: GitState, kind: MergeKind, step: NextStep) {
    val free = at.writable && !actions.busy
    if (step.action == NextAction.Merge && !asksForReady(actions, at, kind)) return MergeButton(actions, at, git)
    Column(Modifier.padding(horizontal = 12.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (step.mode != NextStep.Mode.Button) step.reason?.let { Line(text(it), Palette.Muted, small = true) }
        when (step.action) {
            NextAction.Merge ->
                WideButton(stringResource(R.string.native_ios_actions_ready), free) { actions.choose(SessionAction.Ready) }
            NextAction.End ->
                WideButton(stringResource(R.string.gitrail_decommission_action), free) { actions.choose(SessionAction.End) }
            NextAction.FixCi,
            NextAction.Rebase ->
                if (step.mode != NextStep.Mode.Passive) {
                    val sent = actions.followUp.stepSent
                    val label = if (step.action == NextAction.FixCi) R.string.prrow_fix_ci else R.string.prrow_rebase
                    WideButton(
                        stringResource(if (sent) R.string.prrow_sent else label),
                        free && !sent && step.mode == NextStep.Mode.Button,
                    ) {
                        actions.followUp.sendStep(actions.autopilot?.on == true)
                    }
                }
        }
    }
}

@Composable
private fun MergeButton(actions: SessionActions, at: PrSituation, git: GitState) {
    val merge = actions.merge
    if (merge.sending)
        return Box(Modifier.padding(12.dp)) {
            StatusLine(stringResource(R.string.mergeconfirm_progress, git.number.toString()), Palette.Amber)
        }
    val lock = merge.lock(git, at)
    if (lock == null && MergeConfirmations.isTakeover(git))
        // Never in passing: the sheet names who is responsible.
        return Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
            WideButton(stringResource(R.string.prbadge_merge), merge.free, onClick = merge::ask)
        }
    HoldButton(
        stringResource(R.string.prbadge_merge),
        lock?.let { text(it) } ?: stringResource(R.string.android_merge_hold_hint),
        enabled = merge.canHold,
        onTap = merge::ask,
        onHold = merge::held,
        tint = Palette.Green,
        onPress = merge::press,
    )
}

@Composable
private fun MoreMenu(
    actions: SessionActions,
    at: PrSituation,
    git: GitState,
    kind: MergeKind,
    step: NextStep,
    onShow: (call: String?) -> Unit,
) {
    var open by rememberSaveable { mutableStateOf(false) }
    val free = at.writable && !actions.busy
    val browse = rememberLinkOpener()
    val label = stringResource(R.string.prrow_more_aria)

    @Composable
    fun Item(text: String, enabled: Boolean = true, onClick: () -> Unit) =
        DropdownMenuItem(
            text = { Text(text, color = if (enabled) Palette.Ink else Palette.Faint) },
            onClick = {
                open = false
                onClick()
            },
            enabled = enabled,
        )
    Box {
        TextButton({ open = true }) {
            Text("⋯", Modifier.semantics { contentDescription = label }, style = MaterialTheme.typography.titleLarge)
        }
        DropdownMenu(open, { open = false }, containerColor = Palette.Panel2) {
            if (kind != MergeKind.Merged && MergeRowRules.checksCleared(git) && !at.reviewing)
                Item(
                    stringResource(if (at.verdict == null) R.string.gitrail_review else R.string.gitrail_rereview),
                    free,
                    actions.followUp::review,
                )
            if (offersReady(actions) && !(step.action == NextAction.Merge && asksForReady(actions, at, kind)))
                Item(stringResource(actionLabel(SessionAction.Ready, at.session.readyToMerge)), free) {
                    actions.choose(SessionAction.Ready)
                }
            if (kind == MergeKind.CiFailed)
                MergeRowRules.logsUrl(git)?.let { Item(stringResource(R.string.prrow_logs_link)) { browse(it) } }
            MergeRowRules.webUrl(git.url)?.let { Item(stringResource(R.string.prrow_pr_link)) { browse(it) } }
            if (actions.merge.canHold)
                Item(stringResource(R.string.native_ios_merge_with_options), onClick = actions.merge::ask)
            val artifacts = ArtifactRules.shown(at.session.artifacts)
            if (artifacts.isNotEmpty()) {
                HorizontalDivider(color = Palette.Line)
                ArtifactItems(artifacts, free, actions.followUp::hideArtifacts, onShow) { open = false }
            }
        }
    }
}

@Composable
private fun Section(content: @Composable () -> Unit) {
    HorizontalDivider(color = Palette.Line)
    Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        content()
    }
}

/** How many protected files are named before the rest is only counted. */
private const val FILES_SHOWN = 5

@Composable
private fun SignOff(wait: AutoMergeWait, actions: SessionActions, writable: Boolean) = Section {
    Line(stringResource(R.string.automergebanner_operator_lead), Palette.Amber)
    val files = wait.files.orEmpty()
    val more = files.size - FILES_SHOWN
    val named = files.take(FILES_SHOWN).joinToString() + if (more > 0) " +$more" else ""
    Line(
        if (files.isEmpty()) stringResource(R.string.automergebanner_protected_paths_unknown)
        else stringResource(R.string.automergebanner_protected_paths_files, named),
        small = true,
    )
    val head = wait.headSha
    if (!head.isNullOrEmpty())
        WideButton(stringResource(R.string.automergebanner_protected_paths_signoff, head.take(7)), writable && !actions.busy) {
            actions.followUp.signOff(head)
        }
}

@Composable
private fun StepsDue(actions: SessionActions, at: PrSituation) {
    val due = ManualSteps.due(at.session)
    // After the merge they are in the record of what is owed.
    if (due.isEmpty() || at.git?.let(at::kind) == MergeKind.Merged) return
    Section {
        Line(stringResource(R.string.android_merge_steps_due), Palette.Amber)
        for (step in due) Line("• ${step ?: stringResource(R.string.android_merge_step_unreadable)}")
        WideButton(
            stringResource(R.string.native_merge_ack),
            at.writable && !actions.busy,
            onClick = actions.followUp::acknowledgeSteps,
        )
    }
}

@Composable
private fun OwedSteps(record: PostMergeSteps, followUp: PrFollowUp, enabled: Boolean) = Section {
    Line(stringResource(R.string.owed_title), Palette.Amber)
    for (step in record.steps)
        CheckRow(step.doneAt != null, enabled, { followUp.tick(step.id, it) }) { Line(step.text) }
}

/** A checkbox with what it stands for, in one piece for TalkBack. */
@Composable
fun CheckRow(checked: Boolean, enabled: Boolean, onCheck: (Boolean) -> Unit, content: @Composable () -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = onCheck)
            .heightIn(min = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Checkbox(checked, null, enabled = enabled)
        content()
    }

@Composable
private fun CommentsRow(count: Int, enabled: Boolean, onOpen: () -> Unit) {
    HorizontalDivider(color = Palette.Line)
    Row(
        Modifier.fillMaxWidth()
            .clickable(enabled, role = Role.Button, onClick = onOpen)
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text(ReviewComments.count(count)), Modifier.weight(1f), color = Palette.Amber)
        Text("▸", Modifier.semantics { contentDescription = "" }, color = Palette.Muted)
    }
}
