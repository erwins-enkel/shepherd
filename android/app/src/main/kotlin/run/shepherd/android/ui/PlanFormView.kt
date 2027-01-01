package run.shepherd.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.VisualBlockQuestionForm
import run.shepherd.android.plan.PlanAnswers
import run.shepherd.android.plan.PlanAnswers.Status
import run.shepherd.android.plan.PlanSituation

/** The questions of a plan and what became of their answers (`IOSQuestionFormView.swift`). */
@Composable
fun PlanFormView(answers: PlanAnswers, block: VisualBlockQuestionForm, now: PlanSituation, openInBrowser: () -> Unit) =
    Card {
        val status = answers.status(block, now.gate)
        val form = answers.form(block, now.gate)
        val open = form.questions.associateBy { it.id }
        val recorded = status != Status.Legacy && !status.editable
        for (question in block.questions) {
            val shown = open[question.id]
            if (shown != null && !recorded)
                QuestionView(form, shown, enabled = answers.editable(block, now))
            else Title(question.prompt)
        }
        statusText(status)?.let { (text, color) ->
            StatusLine(answers.why(block)?.takeIf { status == Status.Failed }?.let { text(it) } ?: stringResource(text), color)
        }
        when {
            status == Status.Unconfirmed ->
                WideButton(stringResource(R.string.android_plan_check_again), now.writable) { answers.checkAgain(block) }
            status.editable && now.planning ->
                WideButton(stringResource(R.string.qform_submit), answers.canSend(block, now)) { answers.ask(block) }
        }
        // What isn't delivered, or can't be answered here, can be settled there.
        if (status == Status.Legacy || status == Status.Undelivered || status == Status.Unconfirmed)
            WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
    }

private fun statusText(status: Status) =
    when (status) {
        Status.Open -> null
        Status.Failed -> R.string.qform_submit_error to Palette.Red
        Status.Sending -> R.string.qform_submitting to Palette.Muted
        Status.Delivered -> R.string.qform_sent to Palette.Green
        Status.Pending -> R.string.qform_delivery_pending to Palette.Amber
        Status.Undelivered -> R.string.qform_sent_undelivered to Palette.Amber
        Status.Recorded -> R.string.android_plan_answers_recorded to Palette.Muted
        Status.Checking -> R.string.android_plan_answers_checking to Palette.Muted
        Status.Unconfirmed -> R.string.android_plan_answers_unconfirmed to Palette.Amber
        Status.Legacy -> R.string.qform_legacy_terminal to Palette.Muted
    }
