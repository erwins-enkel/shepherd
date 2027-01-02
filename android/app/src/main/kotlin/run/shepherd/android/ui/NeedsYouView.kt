package run.shepherd.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.Need
import run.shepherd.android.herd.NeedsYou
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.NextAction
import run.shepherd.android.merge.NextStep
import run.shepherd.android.prompts.InPlaceAnswer
import run.shepherd.android.prompts.SessionPrompts
import run.shepherd.android.prompts.requests
import run.shepherd.android.server.AnswerOutcome
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerConnection

/** One session that needs the operator, with everything its row can do. */
class NeedCase(val connection: ServerConnection, feed: FeedState, val at: SessionKey, kind: Need.Kind, autopilot: Boolean) {
    val session: Session? = feed.session(at.session)
    private val host = session?.host?.instanceId
    val prompts: SessionPrompts = connection.prompts.of(at.session, host)
    val actions: SessionActions = connection.actions.of(at.session, host)
    val block: BlockReason? = feed.herdOf(at.session).blocks[at.session]
    val answer: InPlaceAnswer? = if (kind == Need.Kind.Waits) InPlaceAnswer.of(block, prompts.questions::open) else null
    val reachable: Boolean = feed.reaches(at.session)
    val pullRequest: PrSituation? = PrSituation.of(feed, at.session, System.currentTimeMillis())?.let(actions::ruled)
    val step: NextStep? = pullRequest?.takeIf { kind == Need.Kind.CiFailed }?.let { actions.followUp.nextStep(it, autopilot) }

    /** Something is on its way, or has an end that the operator should see where it began. */
    val busy: Boolean
        get() =
            prompts.questions.status != null ||
                prompts.prompts.sending ||
                prompts.prompts.delivered ||
                prompts.prompts.notice != null ||
                actions.busy ||
                actions.feedback != null ||
                actions.followUp.stepSent ||
                actions.merge.sending ||
                actions.sheet != null

    /** What a tap on the row's buttons would be about. When it changes, a finger on its way may mean what was there before. */
    val target: Any
        get() =
            listOf(
                at,
                when (answer) {
                    is InPlaceAnswer.Choice -> answer.ask
                    is InPlaceAnswer.Prompt -> answer.card
                    is InPlaceAnswer.Sheet -> answer.ask.toolUseId
                    null -> null
                },
                step?.action,
                busy,
            )
}

/** Autopilot as the rule that lists the session sees it, at this moment. */
fun repairs(connection: ServerConnection, session: Session?): Boolean =
    session != null && NeedsYou.autopilotFixesCi(session, connection.defaults.state.value) == true

/** True once [target] has stayed the same for a moment: until then a tap may be meant for what was there before. */
@Composable
fun settled(target: Any): Boolean {
    var seen by remember { mutableStateOf(target) }
    LaunchedEffect(target) {
        delay(SETTLE_MS)
        seen = target
    }
    return seen == target
}

/**
 * Keeps the row of [case] where it is while it is [NeedCase.busy] or its sheet is open, and lets go of it afterwards.
 * Lives beside the list, whose rows leave the screen when it is scrolled.
 */
@Composable
fun HoldNeed(case: NeedCase, held: Boolean, sheetOpen: Boolean, onHold: () -> Unit, onRelease: () -> Unit) {
    val flow = case.prompts.questions
    val asks = case.block.requests()
    LaunchedEffect(flow, asks.map { it.toolUseId }) {
        flow.prune(asks)
        // A new question makes the outcome of one that is gone stale.
        if (asks.isNotEmpty() && flow.status?.let { it.outcome != null && asks.none { ask -> ask.toolUseId == it.toolUseId } } == true) flow.clearStatus()
    }
    val prompt = case.block?.prompt
    LaunchedEffect(case.prompts, prompt?.id) { prompt?.let(case.prompts.prompts::sync) }
    val status = flow.status
    LaunchedEffect(flow, status) {
        if (status?.outcome != AnswerOutcome.Delivered) return@LaunchedEffect
        delay(DELIVERED_MS)
        flow.clearStatus()
    }
    val delivered = case.prompts.prompts.delivered
    LaunchedEffect(case.prompts, delivered) {
        if (!delivered) return@LaunchedEffect
        delay(DELIVERED_MS)
        case.prompts.prompts.clearNotice()
    }
    val feedback = case.actions.feedback
    LaunchedEffect(case.actions, feedback) {
        if (feedback?.tone != Feedback.Tone.Done) return@LaunchedEffect
        delay(DELIVERED_MS)
        case.actions.dismissFeedback()
    }
    val busy = case.busy || sheetOpen
    LaunchedEffect(busy, held, case.session == null) {
        when {
            case.session == null -> onRelease()
            busy -> if (!held) onHold()
            held -> {
                // What was just tapped may not have started yet.
                delay(SETTLE_MS)
                onRelease()
            }
        }
    }
}

/** How many need the operator. It says that nobody does only when that is known. */
@Composable
fun NeedsHeading(needs: Needs, actions: List<CustomAccessibilityAction>, onShowAll: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        Box(Modifier.fillMaxWidth().heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
            Text(
                when {
                    needs.count == 1 -> stringResource(R.string.android_needs_one)
                    needs.count > 1 -> stringResource(R.string.android_needs_count, needs.count.toString())
                    needs.none -> stringResource(R.string.android_needs_none)
                    else -> stringResource(R.string.android_needs_none_known)
                },
                Modifier.semantics {
                    heading()
                    customActions = actions
                },
                color = Palette.Bright,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }
        if (needs.unread.isNotEmpty()) Warning(stringResource(R.string.android_needs_unread, needs.unread.distinct().joinToString()))
        if (needs.unsure) Warning(stringResource(R.string.android_needs_unsure))
        if (needs.outside > 0)
            Box(Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onShowAll).heightIn(min = 48.dp), contentAlignment = Alignment.CenterStart) {
                Text(stringResource(R.string.android_needs_outside, needs.outside.toString()), color = Palette.Bright, style = MaterialTheme.typography.bodyMedium)
            }
    }
}

/** Something isn't as it should be. In words and a sign: amber is for what works. */
@Composable
fun Warning(text: String) =
    Text("⚠ $text", Modifier.padding(bottom = 8.dp), color = Palette.Ink, style = MaterialTheme.typography.bodyMedium)

/** What the rows that need the operator do besides opening. */
class NeedTaps(
    /** Before anything is sent: the row must not move from here on. */
    val onHold: () -> Unit,
    val onOpen: () -> Unit,
    val onSheet: () -> Unit,
    val onMerge: () -> Unit,
    val onBrowser: () -> Unit,
    val onMenu: () -> Unit,
    /** What a screen reader offers instead of a swipe and a long press. */
    val more: List<CustomAccessibilityAction>,
)

/** [taps] count only while [settled]. */
@Composable
fun NeedView(row: NeedRow, case: NeedCase, opened: Boolean, settled: Boolean, taps: NeedTaps) {
    /** The buttons stay as they look: they only don't take a tap for a moment. */
    fun tap(run: () -> Unit) {
        if (!settled) return
        taps.onHold()
        run()
    }
    val waits = row.need.kind == Need.Kind.Waits
    val ground = if (opened) Palette.Sel else if (waits) Palette.RedWash else Palette.Panel
    Column(Modifier.fillMaxWidth().background(ground)) {
        if (waits) Question(row, case, opened, settled, taps, ::tap) else PullRequestNeed(row, case, opened, taps, ::tap)
        HorizontalDivider(color = Palette.Line)
    }
}

/** The part of the row that says what it is about and opens the session. Its buttons are stops of their own. */
@Composable
private fun Modifier.opens(said: String, opened: Boolean, taps: NeedTaps) =
    combinedClickable(onLongClick = taps.onMenu, onClick = taps.onOpen).clearAndSetSemantics {
        contentDescription = said
        role = Role.Button
        if (opened) selected = true
        onClick {
            taps.onOpen()
            true
        }
        customActions = taps.more
    }

@Composable
private fun Question(row: NeedRow, case: NeedCase, opened: Boolean, settled: Boolean, taps: NeedTaps, tap: (() -> Unit) -> Unit) {
    val card = row.row.card
    val answer = case.answer
    val question =
        when (answer) {
            is InPlaceAnswer.Choice -> answer.question
            is InPlaceAnswer.Sheet -> answer.question
            is InPlaceAnswer.Prompt -> answer.card.text
            // While an answer is on its way, what it answers stays; the reason to wait may be over by then.
            null -> case.block.requests().firstOrNull()?.questions?.firstOrNull()?.question ?: row.need.reason?.takeIf { !case.busy }?.let { text(it) }
        }
    val where = listOfNotNull(row.row.repo, card.metadata.firstOrNull()?.let { text(it) }, row.row.origin.server).joinToString(" · ")
    Column(Modifier.padding(bottom = 14.dp), Arrangement.spacedBy(10.dp)) {
        val said = listOfNotNull(text(card.statusWords), question, card.title, where, stringResource(R.string.native_ios_session_age, card.age)).joinToString(". ")
        Row(Modifier.fillMaxWidth().opens(said, opened, taps).padding(start = 15.dp, end = 16.dp, top = 12.dp), Arrangement.spacedBy(11.dp)) {
            Canvas(Modifier.padding(top = 4.dp).size(12.dp)) { halo() }
            Column(Modifier.weight(1f), Arrangement.spacedBy(4.dp)) {
                Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(where, Modifier.weight(1f), color = Palette.Ink, style = Readout.copy(lineHeight = 20.sp))
                    Text(card.age, color = Palette.Ink, style = Readout.copy(lineHeight = 20.sp))
                }
                Text(card.title, color = Palette.Muted, fontSize = 13.sp, lineHeight = 18.sp, maxLines = lines(1), overflow = TextOverflow.Ellipsis)
                if (question != null)
                    if (answer is InPlaceAnswer.Prompt) Text(question, color = Palette.Bright, style = Readout.copy(lineHeight = 18.sp))
                    else Text(question, color = Palette.Bright, fontSize = 15.sp, fontWeight = FontWeight.Medium, lineHeight = 21.sp)
            }
        }
        Column(Modifier.padding(start = 38.dp, end = 16.dp), Arrangement.spacedBy(8.dp)) {
            val flow = case.prompts.questions
            val free = case.reachable
            when (answer) {
                is InPlaceAnswer.Choice -> {
                    flow.warning(answer.ask)?.takeIf { flow.status == null }?.let { Warning(stringResource(outcomeText(it))) }
                    answer.options.forEachIndexed { index, option ->
                        Option(option.label, option.description.takeIf { it.isNotEmpty() && it != option.label }, free) {
                            tap { case.prompts.scope.launch { flow.choose(answer.ask, index) } }
                        }
                    }
                    if (answer.other) Option(stringResource(R.string.qform_other), null, free) { tap(taps.onSheet) }
                }
                is InPlaceAnswer.Sheet -> Option(stringResource(R.string.ask_banner_answer), null, free) { tap(taps.onSheet) }
                is InPlaceAnswer.Prompt -> {
                    val prompt = answer.card.prompt
                    answer.card.options.forEachIndexed { index, option ->
                        val label =
                            if (!answer.card.yesNo) option
                            else stringResource(if (index == 0) R.string.assistant_chat_yes else R.string.assistant_chat_no)
                        Option(label, null, free && prompt != null && case.prompts.prompts.isOpen(prompt)) {
                            tap { prompt?.let { case.prompts.prompts.answer(it, index) } }
                        }
                    }
                }
                null -> if (!case.busy) Option(stringResource(R.string.native_ios_epic_open_session), null, true) { if (settled) taps.onOpen() }
            }
            Outcomes(case, taps)
        }
    }
}

/** What becomes of the last answer and the last step. */
@Composable
private fun ColumnScope.Outcomes(case: NeedCase, taps: NeedTaps) {
    val flow = case.prompts.questions
    val prompts = case.prompts.prompts
    val status = flow.status
    val outcome = status?.outcome ?: prompts.notice ?: AnswerOutcome.Delivered.takeIf { prompts.delivered }
    if ((status != null && status.outcome == null) || prompts.sending) StatusLine(stringResource(R.string.ask_result_sending), Palette.Ink)
    else if (outcome != null) {
        OutcomeLine(outcome, { if (status != null) flow.clearStatus() else prompts.clearNotice() }, alert = Palette.Ink)
        if (outcome != AnswerOutcome.Delivered) Option(stringResource(R.string.native_ios_epic_open_web), null, true, taps.onBrowser)
    }
    ActionOutcome(case.actions, alert = Palette.Ink)
}

/** Red or ready: what it is, and the one step that helps. */
@Composable
private fun PullRequestNeed(row: NeedRow, case: NeedCase, opened: Boolean, taps: NeedTaps, tap: (() -> Unit) -> Unit) {
    val card = row.row.card
    val at = case.pullRequest
    val git = at?.git
    val ready = row.need.kind == Need.Kind.Ready
    val state =
        if (!ready) stringResource(R.string.prrow_fact_ci_failed)
        else git?.number?.let { "PR #$it" } ?: stringResource(R.string.herd_seg_ready)
    // Once something was done, its outcome speaks for the row.
    val idle = !case.actions.busy && case.actions.feedback == null
    val lock = if (!idle) null else if (ready && git != null) case.actions.merge.lock(git, at) else case.step?.takeIf { it.mode != NextStep.Mode.Button }?.reason
    val reason = (row.need.reason ?: lock)?.takeIf { idle }?.let { text(it) }
    val where = listOfNotNull(row.row.repo, row.row.origin.server).joinToString(" · ")
    val said = listOfNotNull(card.title, state, where, reason, text(card.metadata.first()), stringResource(R.string.native_ios_session_age, card.age)).joinToString(". ")
    Column(Modifier.padding(vertical = 12.dp), Arrangement.spacedBy(8.dp)) {
        // With a large font the button goes below the name instead of squeezing it.
        FlowRow(
            Modifier.fillMaxWidth().padding(end = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp, Alignment.End),
            verticalArrangement = Arrangement.spacedBy(8.dp),
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                Modifier.weight(1f).widthIn(min = 180.dp).opens(said, opened, taps).heightIn(min = 48.dp).padding(start = 15.dp),
                Arrangement.spacedBy(11.dp),
            ) {
                Canvas(Modifier.padding(top = 4.dp).size(12.dp)) { if (ready) check(Palette.Green) else drawCircle(Palette.Muted, 3.5.dp.toPx(), style = Stroke(1.5.dp.toPx())) }
                Column(Modifier.weight(1f), Arrangement.spacedBy(3.dp)) {
                    Text(
                        card.title,
                        color = Palette.Bright,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                        lineHeight = 20.sp,
                        maxLines = lines(2),
                        overflow = TextOverflow.Ellipsis,
                    )
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(where, color = Palette.Muted, style = Readout)
                        Text(state, color = if (ready) Palette.Green else Palette.RedText, style = Readout)
                    }
                    if (reason != null) Text(reason, color = Palette.Ink, fontSize = 13.sp, lineHeight = 18.sp)
                }
            }
            val step = case.step
            when {
                ready && !idle -> Unit
                ready && git != null && lock == null ->
                    Act(stringResource(MergeRowRules.mergeLabel(git, at.epic != null)), card.title, case.actions.merge.free) { tap(taps.onMerge) }
                !ready && step != null && step.mode != NextStep.Mode.Passive && step.action in steers -> {
                    val sent = case.actions.followUp.stepSent
                    val label = if (step.action == NextAction.FixCi) R.string.prrow_fix_ci else R.string.prrow_rebase
                    Act(stringResource(if (sent) R.string.prrow_sent else label), card.title, !case.actions.busy && !sent && at?.writable == true && step.mode == NextStep.Mode.Button) {
                        // Read again: the switch may have changed since the row was drawn.
                        tap { case.actions.followUp.sendStep(repairs(case.connection, case.session)) }
                    }
                }
                else -> Act(stringResource(R.string.native_ios_epic_open_session), card.title, true, taps.onOpen)
            }
        }
        if (case.actions.merge.sending)
            Box(Modifier.padding(horizontal = 38.dp)) { StatusLine(stringResource(R.string.mergeconfirm_progress, git?.number?.toString() ?: "?"), Palette.Ink) }
        else if (case.actions.busy || case.actions.feedback != null) ActionOutcome(case.actions, Modifier.padding(start = 38.dp, end = 16.dp), alert = Palette.Ink)
    }
}

private val steers = setOf(NextAction.FixCi, NextAction.Rebase)

/** An answer as wide as the row. */
@Composable
private fun Option(label: String, description: String?, enabled: Boolean, onClick: () -> Unit) =
    Column(
        Modifier.fillMaxWidth()
            .border(1.dp, Palette.RedLine, MaterialTheme.shapes.small)
            .clickable(enabled, role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(label, color = if (enabled) Palette.Bright else Palette.Muted, fontSize = 14.sp, lineHeight = 20.sp)
        if (description != null) Text(description, color = Palette.Muted, fontSize = 12.sp, lineHeight = 16.sp)
    }

/** The step of a row. [about]: which one, for who doesn't see it beside the button. */
@Composable
private fun Act(label: String, about: String, enabled: Boolean, onClick: () -> Unit) =
    Box(
        Modifier.border(1.dp, Palette.LineBright, MaterialTheme.shapes.small)
            .clickable(enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "$label: $about" }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, Modifier.clearAndSetSemantics {}, color = if (enabled) Palette.Bright else Palette.Muted, fontSize = 13.sp, fontWeight = FontWeight.Medium)
    }

/** As the merge sheet rests before it takes a tap. */
private const val SETTLE_MS = 350L

/** As long as the chat says it. */
private const val DELIVERED_MS = 4_000L
