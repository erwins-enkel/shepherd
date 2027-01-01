package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import run.shepherd.android.R
import run.shepherd.android.api.models.PlanDecision
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.PlanSummaryCode
import run.shepherd.android.chat.ChatBlock
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.herd.GoalChip
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.herd.ReviewBlock
import run.shepherd.android.herd.Words
import run.shepherd.android.plan.EffortSwitch
import run.shepherd.android.plan.PlanAnswers.Status
import run.shepherd.android.plan.PlanBlock
import run.shepherd.android.plan.PlanEnvironment
import run.shepherd.android.plan.PlanSituation
import run.shepherd.android.plan.PlanSteer
import run.shepherd.android.plan.PlanVersion
import run.shepherd.android.plan.PlanVersion.State
import run.shepherd.android.plan.SessionPlan
import run.shepherd.android.plan.SessionPlan.Action
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerConnection

/** A version together with its parsed text: what is really on the screen. */
private data class Rendered(val version: PlanVersion, val text: List<ChatBlock>)

/** The items of the list above the first block. */
private const val BEFORE_BLOCKS = 3

/** The plan, its questions and the decision about it (`IOSPlanView.swift`). */
@Composable
fun PlanView(connection: ServerConnection, id: String, onOpen: (String) -> Unit) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val now = remember(feed, id) { PlanSituation.of(feed, id) } ?: return
    val work = remember(connection, id) { connection.plans.of(id) }
    val plan = work.plan
    val gate = now.gate
    // The agent writes the file while it works, so its status counts as well.
    LaunchedEffect(plan, gate?.updatedAt, gate?.planHash, gate?.livePlanHash, now.planning, now.session.status, feed.live) {
        plan.load()
    }
    LaunchedEffect(plan, now) { plan.sync() }
    val version = plan.version(now)
    val rendered by
        produceState<Rendered?>(null, version) {
            value = Rendered(version, withContext(Dispatchers.Default) { ChatMarkdown.blocks(version.text) })
        }
    val blocks =
        remember(gate?.blocks, version.state) {
            // The other blocks describe the plan that was approved, not the one that is there now.
            PlanBlock.of(gate?.blocks).filter { version.state != State.ChangedAfterApproval || it is PlanBlock.Form }
        }
    val openLink = rememberLinkOpener()
    val openInBrowser = { openLink(connection.webAddress(id)) }

    Column(Modifier.fillMaxSize()) {
        // Above the list, so that it is seen wherever the plan is scrolled to.
        plan.notice?.let {
            Column(Modifier.padding(start = 16.dp, top = 8.dp, end = 4.dp), horizontalAlignment = Alignment.End) {
                Text(
                    text(it),
                    Modifier.fillMaxWidth().padding(end = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = Palette.Amber,
                    style = MaterialTheme.typography.bodyMedium,
                )
                TextButton(plan::dismissNotice) { Text(stringResource(R.string.common_close)) }
            }
        }
        val list = rememberLazyListState()
        val sending = blocks.indexOfFirst { it is PlanBlock.Form && work.answers.status(it.block, gate) == Status.Sending }
        LaunchedEffect(sending) {
            // The form shrinks to its outcome, which would otherwise be out of sight.
            if (sending >= 0) list.scrollToItem(BEFORE_BLOCKS + sending)
        }
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            list,
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item { Overview(now) }
            item { VersionNote(plan, now, version) }
            if (blocks.isNotEmpty()) {
                item { Line(stringResource(R.string.planpanel_proposed_caption), Palette.Muted, small = true) }
                itemsIndexed(blocks) { _, block ->
                    PlanBlockView(block, onOpen) { PlanFormView(work.answers, it.block, now, openInBrowser) }
                }
            }
            itemsIndexed(rendered?.text.orEmpty()) { _, block -> MarkdownView(listOf(block), onOpen = onOpen) }
            if (gate != null) item { Verdict(gate, onOpen) }
            item { Decision(plan, now, rendered?.version?.takeIf { it == version }) }
            if (work.steer.offered(now)) item { SteerView(work.steer, now, openInBrowser) }
        }
    }

    if (plan.confirming != null)
        Confirm(
            stringResource(R.string.planpanel_go),
            stringResource(R.string.planpanel_native_go_confirm, now.session.name),
            enabled = !plan.loading,
            plan::confirmGo,
            plan::cancelGo,
        )
    work.answers.confirming?.let { block ->
        val count = work.answers.form(block, gate).questions.size
        Confirm(
            stringResource(R.string.qform_submit),
            stringResource(R.string.qform_native_confirm_body, count.toString()),
            enabled = true,
            work.answers::confirm,
            work.answers::cancel,
        )
    }
}

@Composable
private fun Confirm(action: String, text: String, enabled: Boolean, onConfirm: () -> Unit, onCancel: () -> Unit) =
    AlertDialog(
        onDismissRequest = onCancel,
        text = { Text(text) },
        confirmButton = { TextButton(onConfirm, enabled = enabled) { Text(action) } },
        dismissButton = { TextButton(onCancel) { Text(stringResource(R.string.common_cancel)) } },
    )

/** Where the plan stands, and who writes and reviews it. */
@Composable
private fun Overview(now: PlanSituation) =
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        PlanGateChip.chip(now.session, now.gate, now.reviewing)?.let { chip ->
            val label = PlanGateChip.label(chip)
            Text(text(label.text), color = color(label.tint), style = MaterialTheme.typography.labelLarge)
            Line(text(PlanGateChip.status(chip, PlanGateChip.canResolveStall(now.session, now.gate, now.reviewing))))
        }
        GoalChip.of(now.session)?.let { goal ->
            Line(text(goal.description))
            Line(text(goal.explanation.summary), Palette.Muted, small = true)
            goal.explanation.sections.lastOrNull()?.let { Line(text(it.text), Palette.Muted, small = true) }
        }
        if (!now.writable) StatusLine(stringResource(R.string.native_ios_plan_readonly), Palette.Muted)
        Environment(R.string.planpanel_env_plan, PlanEnvironment.planner(now.session))
        now.session.executionEffort?.takeIf { now.planning }?.let {
            Environment(R.string.newtask_execution_effort_label, listOf(EffortSwitch.tier(it)))
        }
        Environment(R.string.planpanel_env_review, PlanEnvironment.reviewer(now.reviewer, now.gate))
    }

@Composable
private fun Environment(label: Int, parts: List<Words>) =
    Line("${stringResource(label)}: ${parts.map { text(it) }.joinToString(" · ")}", Palette.Muted, small = true)

/** Which text is shown, or why there is none. */
@Composable
private fun VersionNote(plan: SessionPlan, now: PlanSituation, version: PlanVersion) =
    when {
        version.state == State.ChangedAfterApproval ->
            StatusLine(stringResource(R.string.android_plan_current_unreviewed), Palette.Amber)
        plan.unknownEdit(now) ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusLine(stringResource(R.string.android_plan_current_failed), Palette.Amber)
                WideButton(stringResource(R.string.common_retry), onClick = plan::load)
            }
        version.state == State.Draft -> Line(stringResource(R.string.planpanel_draft_unreviewed), Palette.Amber)
        version.state == State.DraftLoading -> StatusLine(stringResource(R.string.planpanel_draft_loading), Palette.Muted)
        version.state == State.DraftFailed ->
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                StatusLine(stringResource(R.string.planpanel_draft_load_failed), Palette.Red)
                WideButton(stringResource(R.string.common_retry), !plan.loading, onClick = plan::load)
            }
        version.state == State.Missing || version.text.isBlank() ->
            StatusLine(stringResource(R.string.planpanel_empty), Palette.Muted)
        now.edited && !now.planning -> Line(stringResource(R.string.planpanel_edited_note), Palette.Amber)
        else -> {}
    }

@Composable
private fun Verdict(gate: PlanGate, onOpen: (String) -> Unit) = Card {
    Title(stringResource(R.string.planpanel_verdict))
    when (gate.summaryCode) {
        null -> if (gate.summary.isNotEmpty()) Line(gate.summary)
        PlanSummaryCode.membraneMinusLaunch -> Line(stringResource(R.string.planpanel_membrane_launch))
        else -> Line(stringResource(R.string.planpanel_no_verdict))
    }
    if (gate.body.isNotEmpty()) Markdown(gate.body, onOpen)
    if (gate.findings.isNotEmpty()) Title(stringResource(R.string.planpanel_findings))
    for (finding in gate.findings) Line("• $finding")
}

/** Review, Go and the ways out of a stall. [shown] is null until the version is on the screen. */
@Composable
private fun Decision(plan: SessionPlan, now: PlanSituation, shown: PlanVersion?) =
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val gate = now.gate
        val stalled = PlanGateChip.canResolveStall(now.session, gate, now.reviewing)
        if (plan.heldAtCap)
            Line(
                stringResource(if (stalled) R.string.planpanel_review_at_cap else R.string.planpanel_review_at_cap_no_resume),
                Palette.Amber,
            )
        if (stalled) {
            val resuming = plan.busy == Action.Resume
            val dismissing = plan.busy == Action.Dismiss
            WideButton(
                stringResource(if (resuming) R.string.planpanel_quota_resuming else R.string.planpanel_quota_resume),
                plan.canAct(now, Action.Resume),
            ) {
                plan.resolveStall(resume = true)
            }
            WideButton(
                stringResource(if (dismissing) R.string.planpanel_quota_dismissing else R.string.planpanel_quota_dismiss),
                plan.canAct(now, Action.Dismiss),
            ) {
                plan.resolveStall(resume = false)
            }
        }
        val effort = plan.effortSwitch(now)
        if (effort != null) Line(text(effort.line), if (effort.withheld) Palette.Amber else Palette.Muted)
        val canGo = shown != null && plan.canAct(now, Action.Go)
        if (effort?.withheld == true) {
            WideButton(stringResource(R.string.effort_switch_retry_go), canGo) { shown?.let { plan.retryGo(it, false) } }
            WideButton(stringResource(R.string.effort_switch_go_planning), canGo) { shown?.let { plan.retryGo(it, true) } }
        }
        if (PlanGateChip.offersReview(now.session, gate))
            WideButton(
                stringResource(
                    if (now.reviewing || plan.inFlight(now) && plan.busy in REVIEWS) R.string.planpanel_reviewing
                    else R.string.planpanel_review_now
                ),
                plan.canAct(now, Action.Review),
                onClick = plan::review,
            )
        if (plan.offersGo(now) && effort?.withheld != true)
            WideButton(stringResource(R.string.planpanel_go), canGo, Palette.Green) { shown?.let(plan::askGo) }
        if (plan.reviewBlock(now) == ReviewBlock.Approved)
            Line(stringResource(R.string.planpanel_review_already_approved), Palette.Muted, small = true)
        if (gate?.decision == PlanDecision.changes_requested && !gate.approved && gate.round < gate.cap)
            Line(
                stringResource(R.string.plangate_review_spends_round, gate.round.toString(), gate.cap.toString()),
                Palette.Muted,
                small = true,
            )
    }

/** A review being sent, or one that was started and isn't listed yet. */
private val REVIEWS = setOf(null, Action.Review)

@Composable
private fun SteerView(steer: PlanSteer, now: PlanSituation, openInBrowser: () -> Unit) =
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val findings = now.gate?.findings.orEmpty().joinToString("\n") { "• $it" }
        val message =
            stringResource(R.string.plangate_repair_steer, findings.ifEmpty { stringResource(R.string.plangate_repair_no_findings) })
        when {
            steer.sent(now) -> StatusLine(stringResource(R.string.plangate_repair_sent), Palette.Green)
            !steer.isOpen(now) ->
                WideButton(stringResource(R.string.plangate_menu_send_changes), now.writable) { steer.prepare(message) }
            else -> {
                val label = stringResource(R.string.plangate_menu_editor_label)
                OutlinedTextField(
                    steer.draft.orEmpty(),
                    steer::edit,
                    Modifier.fillMaxWidth().semantics { contentDescription = label },
                    label = { Text(label) },
                    readOnly = steer.sending,
                    maxLines = 12,
                )
                steer.problem?.let { problem ->
                    StatusLine(problemText(problem), Palette.Red)
                    if (problem == SendProblem.NotSubmitted || problem == SendProblem.NotReached)
                        WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
                }
                if (now.prompting) StatusLine(stringResource(R.string.android_plan_steer_waiting), Palette.Amber)
                WideButton(
                    stringResource(if (steer.sending) R.string.qform_submitting else R.string.plangate_menu_editor_send),
                    steer.canSend(now),
                    onClick = steer::send,
                )
                WideButton(stringResource(R.string.common_cancel), !steer.sending, Palette.Muted, steer::close)
            }
        }
    }
