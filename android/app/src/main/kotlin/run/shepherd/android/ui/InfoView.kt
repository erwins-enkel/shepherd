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
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.Session
import run.shepherd.android.grants.GrantSituation
import run.shepherd.android.herd.HerdData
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
        herd.recaps[session.id]?.let { RecapEntry(connection, session, it) }
        val status = SessionCard.statusText(herd.shown(session))
        session.usagePause?.let { UsagePauseView(it) }
        GrantSituation.of(feed, session.id)?.let { Grants(grants, it) }
        if (feed.live && (herd.ghRequests == null || herd.repoRequests == null))
            Line(stringResource(R.string.android_grants_requests_unread), Palette.Muted, small = true)
        Field(stringResource(R.string.native_detail_status_label), stringResource(status))
        Field(stringResource(R.string.native_ios_detail_task), session.desig)
        session.host?.let { Field(stringResource(R.string.native_connect_detail_server), stringResource(R.string.remote_runs_on, it.name)) }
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
