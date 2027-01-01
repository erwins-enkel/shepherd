package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.ReviewFeedbackItem
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.merge.ReviewComments

/** The comments the agent doesn't have yet, to pass on or dismiss (`IOSReviewFeedbackSheet.swift`). */
@Composable
fun ReviewFeedbackSheet(actions: SessionActions, at: PrSituation?) {
    val followUp = actions.followUp
    val comments = at?.comments.orEmpty()
    // The server takes them away once they are sent or dismissed.
    LaunchedEffect(comments.isEmpty(), actions.busy) { if (comments.isEmpty() && !actions.busy) actions.dismiss() }
    Column(
        Modifier.padding(horizontal = 20.dp).padding(bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        LazyColumn(Modifier.weight(1f, fill = false), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            item("intro") {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    SheetTitle(stringResource(R.string.reviewfeedback_title))
                    Line(stringResource(R.string.reviewfeedback_intro), Palette.Muted, small = true)
                    if (at?.commentsPaused == true)
                        Line(stringResource(R.string.reviewfeedback_paused_note), Palette.Amber, small = true)
                }
            }
            items(comments, { "comment ${it.id}" }) { comment ->
                Comment(comment, followUp.isIncluded(comment.id), !actions.busy) { followUp.include(comment.id, it) }
            }
        }
        ActionOutcome(actions)
        val free = at?.writable == true && !actions.busy && comments.any { followUp.isIncluded(it.id) }
        WideButton(stringResource(R.string.reviewfeedback_send), free, onClick = followUp::sendComments)
        WideButton(stringResource(R.string.reviewfeedback_dismiss), free, Palette.Red, followUp::dismissComments)
    }
}

@Composable
private fun Comment(comment: ReviewFeedbackItem, included: Boolean, enabled: Boolean, onInclude: (Boolean) -> Unit) =
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        HorizontalDivider(color = Palette.Line)
        val bot = if (comment.isBot) " · ${stringResource(R.string.reviewfeedback_bot)}" else ""
        CheckRow(included, enabled, onInclude) {
            Column {
                Line("@${comment.author}$bot", Palette.Bright)
                Line(text(ReviewComments.where(comment)), Palette.Muted, small = true)
            }
        }
        // Anyone may have written it: Markdown only, without pictures.
        MarkdownView(remember(comment.body) { ChatMarkdown.blocks(comment.body, breaks = true) }) {}
    }
