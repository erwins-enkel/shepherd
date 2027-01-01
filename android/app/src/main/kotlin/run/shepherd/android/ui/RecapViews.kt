package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.RecapVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.plan.PlanBlock
import run.shepherd.android.queues.RecapPreview
import run.shepherd.android.server.ServerConnection

/** The headline of a finished recap, which opens all of it (`IOSRecapSheet`). [listed] comes from the session list, without blocks. */
@Composable
fun RecapEntry(connection: ServerConnection, session: Session, listed: Recap) {
    if (listed.state != RecapState.ready) return RecapView(listed)
    var open by rememberSaveable { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().clickable(role = Role.Button) { open = true }.heightIn(min = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            listed.verdict?.let { Text(verdictText(it), color = verdictColor(it)) }
            Text(
                listed.headline.ifEmpty { stringResource(R.string.feat_visual_recap_title) },
                color = Palette.Bright,
                fontWeight = FontWeight.SemiBold,
                style = MaterialTheme.typography.titleMedium,
            )
        }
        Text("▸", Modifier.clearAndSetSemantics {}, color = Palette.Muted)
    }
    if (open) HeldSheet(busy = false, { open = false }) { RecapContents(connection, session, listed) }
}

@Composable
private fun RecapContents(connection: ServerConnection, session: Session, listed: Recap) {
    val host = session.host?.instanceId
    val scope = rememberCoroutineScope()
    val page = remember(connection, session.id, host) { RecapPreview(connection.sessionsOn(host)::recap, scope) }
    val read = { page.read(session.id, since = listed.updatedAt) }
    LaunchedEffect(page, listed.updatedAt) { read() }
    val full = page.recap?.takeIf { it.updatedAt >= listed.updatedAt }
    Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        when {
            page.problem != null || page.outdated -> {
                StatusLine(stringResource(R.string.recap_detail_load_failed), Palette.Red)
                WideButton(stringResource(R.string.common_retry), onClick = read)
            }
            full == null -> Loading()
        }
        FullRecap(full ?: listed)
    }
}

/** The recap with its visual blocks and the changed files. */
@Composable
fun FullRecap(recap: Recap) {
    val open = rememberLinkOpener()
    RecapView(recap)
    val blocks = remember(recap) { PlanBlock.of(recap.blocks) }
    // The questions of a plan were answered long ago.
    for (block in blocks) PlanBlockView(block, open) { Line(stringResource(R.string.vblock_native_not_rendered), Palette.Muted) }
    val files = recap.changedFiles.orEmpty()
    if (files.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Line(stringResource(R.string.recap_changed_files), Palette.Muted)
        for (file in files)
            Text(file, color = Palette.Ink, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    }
}

@Composable
fun RecapView(recap: Recap) =
    SelectionContainer {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (recap.state) {
                RecapState.generating -> Text(stringResource(R.string.recap_generating), color = Palette.Muted)
                RecapState.failed -> Text(stringResource(R.string.recap_failed), color = Palette.Red)
                RecapState.empty -> Text(stringResource(R.string.recap_empty_legacy), color = Palette.Muted)
                else -> recap.verdict?.let { Text(verdictText(it), color = verdictColor(it)) }
            }
            if (recap.headline.isNotEmpty())
                Text(
                    recap.headline,
                    Modifier.semantics { heading() },
                    color = Palette.Bright,
                    fontWeight = FontWeight.SemiBold,
                    style = MaterialTheme.typography.titleMedium,
                )
            if (recap.body.isNotEmpty()) MarkdownView(remember(recap.body) { ChatMarkdown.blocks(recap.body) }) {}
            if (recap.openItems.isNotEmpty()) {
                Text(stringResource(R.string.recap_open_items), color = Palette.Muted)
                for (item in recap.openItems) Text("• $item", style = MaterialTheme.typography.bodyMedium)
            }
        }
    }

@Composable
fun verdictText(verdict: RecapVerdict): String =
    stringResource(
        when (verdict) {
            RecapVerdict.ready -> R.string.recap_verdict_ready
            RecapVerdict.parked -> R.string.recap_verdict_parked
            RecapVerdict.needs_attention -> R.string.recap_verdict_needs_attention
            RecapVerdict.unknown_default_open_api -> R.string.android_unknown
        }
    )

fun verdictColor(verdict: RecapVerdict) =
    when (verdict) {
        RecapVerdict.ready -> Palette.Green
        RecapVerdict.needs_attention -> Palette.Amber
        else -> Palette.Muted
    }
