package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.prompts.PromptAnswer
import run.shepherd.android.prompts.PromptCard
import run.shepherd.android.server.AnswerOutcome

/** An open terminal prompt with its options, and how the last answer to one went. */
@Composable
fun PromptCardView(answer: PromptAnswer, card: PromptCard?, openInBrowser: () -> Unit, reachable: Boolean) {
    val prompt = card?.prompt
    LaunchedEffect(answer, prompt?.id) { prompt?.let(answer::sync) }
    val notice = answer.notice
    if (card == null && notice == null) return
    val label = stringResource(R.string.chat_block_aria)
    Column(
        Modifier.verticalScroll(rememberScrollState()).padding(12.dp).semantics { contentDescription = label },
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (card != null) {
            if (card.partial) Note(R.string.android_prompt_partial)
            TerminalText(card.text)
            card.plan?.let {
                TerminalText(it.plan)
                if (it.truncated) Note(R.string.plan_banner_truncated)
            }
            card.options.forEachIndexed { index, option ->
                val text =
                    if (!card.yesNo) option
                    else stringResource(if (index == 0) R.string.assistant_chat_yes else R.string.assistant_chat_no)
                WideButton(text, enabled = reachable && prompt != null && answer.isOpen(prompt)) { prompt?.let { answer.answer(it, index) } }
            }
            if (card.serverOutdated) Note(R.string.android_prompt_update_server)
        }
        if (answer.sending) StatusLine(stringResource(R.string.ask_result_sending), Palette.Muted)
        if (notice != null) OutcomeLine(notice, answer::clearNotice)
        if (notice != null || card?.needsBrowser == true)
            WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
    }
}

/** Untrusted terminal text and plans: shown as they are, never as Markdown. */
@Composable
private fun TerminalText(text: String) = SelectionContainer {
    Text(text, color = Palette.Bright, fontFamily = Mono, style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun Note(text: Int) =
    Text(stringResource(text), color = Palette.Muted, style = MaterialTheme.typography.bodyMedium)

/** How an answer went, with a way to put the message away. [alert]: the colour of what went wrong. */
@Composable
fun OutcomeLine(outcome: AnswerOutcome, onClear: () -> Unit, alert: Color = Palette.Amber) =
    Row(verticalAlignment = Alignment.CenterVertically) {
        val fine = outcome == AnswerOutcome.Delivered
        Column(Modifier.weight(1f)) { StatusLine("${if (fine) "✓" else "⚠"} ${stringResource(outcomeText(outcome))}", if (fine) Palette.Green else alert) }
        val close = stringResource(R.string.common_close)
        TextButton(onClear) { Text("✕", Modifier.semantics { contentDescription = close }, color = Palette.Muted) }
    }
