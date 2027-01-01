package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.RecapVerdict
import run.shepherd.android.api.models.Session
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.grants.GrantSituation
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.SessionBadges
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.server.ServerConnection

@Composable
fun InfoView(connection: ServerConnection, session: Session, herd: HerdData) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val host = session.host?.instanceId
    val grants = remember(connection, session.id, host) { connection.grants.of(session.id, host) }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(20.dp),
    ) {
        herd.recaps[session.id]?.let { RecapView(it) }
        val status = SessionCard.statusText(herd.shown(session))
        session.usagePause?.let { UsagePauseView(it) }
        GrantSituation.of(feed, session.id)?.let { Grants(grants, it) }
        if (feed.live && (herd.ghRequests == null || herd.repoRequests == null))
            Line(stringResource(R.string.android_grants_requests_unread), Palette.Muted, small = true)
        Field(stringResource(R.string.native_detail_status_label), stringResource(status))
        Field(stringResource(R.string.native_ios_detail_task), session.desig)
        session.host?.let { Field(stringResource(R.string.native_connect_detail_server), stringResource(R.string.remote_runs_on, it.name)) }
        PullRequest(session, herd)
        Field(stringResource(R.string.native_ios_detail_path), session.repoPath)
        session.branch?.let { Field(stringResource(R.string.native_ios_detail_branch), it) }
        Field(stringResource(R.string.newtask_prompt_label), session.prompt)
    }
}

@Composable
private fun Field(label: String, value: String) =
    Field(label) { SelectionContainer { Text(value, color = Palette.Ink, style = MaterialTheme.typography.bodyMedium) } }

@Composable
private fun Field(label: String, content: @Composable ColumnScope.() -> Unit) =
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, color = Palette.Muted, style = MaterialTheme.typography.labelMedium)
        content()
    }

@Composable
private fun PullRequest(session: Session, herd: HerdData) {
    val badge = SessionBadges.pr(herd.git[session.id])
    val open = rememberLinkOpener()
    val label = stringResource(R.string.native_detail_tab_git)
    if (badge == null) return Field(label, stringResource(R.string.native_detail_git_none))
    Field(label) {
        val markers = badge.markers.map { text(it.text) }
        Text(
            (listOf(text(badge.text)) + markers).joinToString(" · "),
            color = Palette.Ink,
            style = MaterialTheme.typography.bodyMedium,
        )
        badge.link?.let { link -> WideButton(text(link.label)) { open(link.url) } }
    }
}

@Composable
fun RecapView(recap: Recap) =
    SelectionContainer {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (recap.state) {
                RecapState.generating -> Text(stringResource(R.string.recap_generating), color = Palette.Muted)
                RecapState.failed -> Text(stringResource(R.string.recap_failed), color = Palette.Red)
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
