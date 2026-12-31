package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import run.shepherd.android.chat.ChatBlock
import run.shepherd.android.chat.StyledText
import run.shepherd.android.chat.TextStyle

/** Markdown on the screen. [onOpen] gets the id of a session whose task name was tapped. */
@Composable
fun MarkdownView(blocks: List<ChatBlock>, modifier: Modifier = Modifier, onOpen: (String) -> Unit) =
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        for (block in blocks)
            Row(Modifier.padding(start = 12.dp * block.depth.coerceAtMost(5))) {
                block.marker?.let { Text(it, Modifier.widthIn(min = 18.dp).padding(end = 4.dp), style = body()) }
                Content(block.content, onOpen)
            }
    }

@Composable private fun body() = MaterialTheme.typography.bodyMedium

@Composable
private fun Content(content: ChatBlock.Content, onOpen: (String) -> Unit) {
    when (content) {
        is ChatBlock.Prose ->
            if (content.heading)
                Text(
                    annotated(content.text, onOpen),
                    Modifier.semantics { heading() },
                    color = Palette.Bright,
                    fontWeight = FontWeight.SemiBold,
                    style = MaterialTheme.typography.titleMedium,
                )
            else Text(annotated(content.text, onOpen), style = body())
        is ChatBlock.Preformatted ->
            Text(
                content.text,
                Modifier.fillMaxWidth().background(Palette.Panel2).horizontalScroll(rememberScrollState()).padding(8.dp),
                fontFamily = FontFamily.Monospace,
                softWrap = false,
                style = MaterialTheme.typography.bodySmall,
            )
        is ChatBlock.Table ->
            Column(Modifier.horizontalScroll(rememberScrollState())) {
                content.rows.forEachIndexed { index, row ->
                    // Every cell is as high as the highest of its row.
                    Row(Modifier.height(IntrinsicSize.Min)) {
                        for (cell in row)
                            Text(
                                annotated(cell, onOpen),
                                Modifier.width(140.dp).fillMaxHeight().border(0.5.dp, Palette.Line).padding(6.dp),
                                fontWeight = if (index == 0) FontWeight.SemiBold else null,
                                style = MaterialTheme.typography.bodySmall,
                            )
                    }
                }
            }
        ChatBlock.Rule -> HorizontalDivider(Modifier.padding(vertical = 4.dp))
    }
}

@Composable
private fun annotated(text: StyledText, onOpen: (String) -> Unit): AnnotatedString {
    val openLink = rememberLinkOpener()
    return remember(text, onOpen, openLink) {
        AnnotatedString.Builder(text.text)
            .apply {
                for ((start, end, style) in text.spans)
                    when (style) {
                        TextStyle.Bold -> addStyle(SpanStyle(fontWeight = FontWeight.SemiBold), start, end)
                        TextStyle.Italic -> addStyle(SpanStyle(fontStyle = FontStyle.Italic), start, end)
                        TextStyle.Strike -> addStyle(SpanStyle(textDecoration = TextDecoration.LineThrough), start, end)
                        TextStyle.Code ->
                            addStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = Palette.Panel2), start, end)
                        is TextStyle.Web -> addLink(link(style.url) { openLink(style.url) }, start, end)
                        is TextStyle.Session -> addLink(link(style.id) { onOpen(style.id) }, start, end)
                    }
            }
            .toAnnotatedString()
    }
}

private fun link(tag: String, open: () -> Unit) =
    LinkAnnotation.Clickable(
        tag,
        TextLinkStyles(SpanStyle(color = Palette.Amber, textDecoration = TextDecoration.Underline)),
    ) {
        open()
    }
