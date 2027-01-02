package run.shepherd.android.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.prompts.QuestionForm
import run.shepherd.android.prompts.QuestionForm.Kind
import run.shepherd.android.prompts.SessionPrompts
import run.shepherd.android.server.AnswerOutcome

/** The agent's open questions: a row for each, and the sheet that answers one (`IOSAskViews.swift`). */
@Composable
fun AskView(prompts: SessionPrompts, asks: List<PendingAsk>, openInBrowser: () -> Unit, reachable: Boolean) {
    val flow = prompts.questions
    LaunchedEffect(flow, asks.map { it.toolUseId }) { flow.sync(asks) }
    val status = flow.status
    LaunchedEffect(status) {
        if (status?.outcome != AnswerOutcome.Delivered) return@LaunchedEffect
        delay(4.seconds)
        flow.clearStatus()
    }
    val open = flow.open(asks)
    if (status != null || open.isNotEmpty())
        Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (val outcome = status?.outcome) {
                null -> if (status != null) StatusLine(stringResource(R.string.ask_result_sending), Palette.Muted)
                else -> {
                    OutcomeLine(outcome, flow::clearStatus)
                    if (outcome != AnswerOutcome.Delivered)
                        WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
                }
            }
            for (ask in open) AskRow(ask) { flow.reopen(ask) }
        }
    val presented = asks.firstOrNull { it.toolUseId == flow.presented } ?: return
    AskSheet(
        flow.form(presented),
        flow.warning(presented),
        openInBrowser,
        reachable,
        onSubmit = { prompts.scope.launch { flow.submit(presented) } },
        onDismiss = flow::dismiss,
    )
}

@Composable
private fun AskRow(ask: PendingAsk, onAnswer: () -> Unit) =
    Row(verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(stringResource(R.string.ask_center_title), color = Palette.Amber, style = MaterialTheme.typography.labelLarge)
            Text(
                ask.questions.firstOrNull()?.question.orEmpty(),
                color = Palette.Ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        TextButton(onAnswer, Modifier.heightIn(min = 48.dp)) { Text(stringResource(R.string.ask_banner_answer)) }
    }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun AskSheet(
    form: QuestionForm,
    warning: AnswerOutcome?,
    openInBrowser: () -> Unit,
    reachable: Boolean,
    onSubmit: () -> Unit,
    onDismiss: () -> Unit,
) =
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Palette.Panel,
    ) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            Text(
                stringResource(R.string.ask_center_title),
                Modifier.semantics { heading() },
                color = Palette.Bright,
                style = MaterialTheme.typography.titleLarge,
            )
            if (warning != null) StatusLine(stringResource(outcomeText(warning)), Palette.Amber)
            Text(
                stringResource(R.string.ask_dialog_hint),
                color = Palette.Muted,
                style = MaterialTheme.typography.bodyMedium,
            )
            for (question in form.questions) QuestionView(form, question)
            WideButton(stringResource(R.string.ask_banner_answer), enabled = reachable && form.complete, onClick = onSubmit)
            // A question this app doesn't know can only be answered there.
            if (warning != null || form.questions.any { it.kind == Kind.Unknown })
                WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
        }
    }

/** One question with its answer, for the agent's questions and a plan's. */
@Composable
fun QuestionView(form: QuestionForm, question: QuestionForm.Question, enabled: Boolean = true) =
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (question.header.isNotEmpty())
            Text(question.header.uppercase(), color = Palette.Amber, style = MaterialTheme.typography.labelMedium)
        Text(
            question.prompt,
            Modifier.semantics { heading() },
            color = Palette.Bright,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.bodyLarge,
        )
        when (question.kind) {
            Kind.Single -> R.string.qform_kind_single
            Kind.Multi -> if (form.emptyMulti) R.string.qform_kind_multi_optional else R.string.qform_kind_multi
            Kind.Freeform -> R.string.qform_kind_freeform
            Kind.Unknown -> R.string.android_unknown
        }.let { Text(stringResource(it), color = Palette.Muted, style = MaterialTheme.typography.bodySmall) }
        val single = question.kind == Kind.Single
        if (single || question.kind == Kind.Multi)
            question.options.forEachIndexed { index, option ->
                val description = option.description.takeIf { it.isNotEmpty() && it != option.label }
                Choice(option.label, description, single, form.isChosen(question, index), enabled) {
                    form.choose(question, index)
                }
            }
        if (question.allowsOther)
            Choice(stringResource(R.string.qform_other), null, single, form.isOther(question), enabled) {
                form.chooseOther(question)
            }
        if (question.kind == Kind.Freeform || form.isOther(question)) {
            val freeform = question.kind == Kind.Freeform
            OutlinedTextField(
                form.text(question),
                { form.write(question, it) },
                Modifier.fillMaxWidth().semantics { contentDescription = question.prompt },
                enabled = enabled,
                placeholder = {
                    Text(
                        stringResource(if (freeform) R.string.qform_freeform_placeholder else R.string.qform_other_placeholder)
                    )
                },
                minLines = if (freeform) 3 else 1,
                maxLines = 8,
            )
        }
    }

@Composable
private fun Choice(
    label: String,
    description: String?,
    single: Boolean,
    chosen: Boolean,
    enabled: Boolean,
    onChoose: () -> Unit,
) {
    val input =
        if (single) Modifier.selectable(chosen, enabled, role = Role.RadioButton, onClick = onChoose)
        else Modifier.toggleable(chosen, enabled, role = Role.Checkbox, onValueChange = { onChoose() })
    Column(
        Modifier.fillMaxWidth()
            .border(1.dp, if (chosen) Palette.Amber else Palette.Line, MaterialTheme.shapes.small)
            .then(input)
            .heightIn(min = 48.dp)
            .padding(12.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(label, color = if (chosen) Palette.Amber else Palette.Ink, style = MaterialTheme.typography.bodyLarge)
        if (description != null) Text(description, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }
}
