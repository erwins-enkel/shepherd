package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SecondaryTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.server.ServerConnection

enum class SessionTab(@StringRes val title: Int) {
    Chat(R.string.viewport_chat_tab),
    Activity(R.string.native_detail_tab_activity),
    Info(R.string.native_ios_detail_info);

    companion object {
        /** A clean terminal is a bare shell: it has no agent to chat with. */
        fun of(session: Session): List<SessionTab> = if (session.terminal == true) entries - Chat else entries
    }
}

/** One session. [onOpen] opens another one that this one mentions. */
@Composable
fun SessionScreen(connection: ServerConnection, id: String, onBack: () -> Unit, onOpen: (String) -> Unit) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val session = feed.herd.sessions.firstOrNull { it.id == id }
    val problem = feed.problem
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Header(session, feed.herd, onBack)
            // The error below says the same with more detail.
            if (feed.loaded || problem == null) ConnectionLine(connection.profile.name, freshness(feed))
            when {
                session != null -> Tabs(connection, session, feed.herd, onOpen)
                feed.loaded ->
                    Column(Modifier.padding(16.dp)) {
                        StatusLine(stringResource(R.string.native_error_not_found), Palette.Muted)
                    }
                problem != null ->
                    Failure(problem, Modifier.padding(16.dp), retry = connection.feed::refresh.takeUnless { feed.refreshing })
                else -> Loading()
            }
        }
    }
}

@Composable
private fun Header(session: Session?, herd: HerdData, onBack: () -> Unit) =
    Row(Modifier.fillMaxWidth().padding(end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        val back = stringResource(R.string.issuedetail_back)
        TextButton(onBack) {
            Text("‹", Modifier.semantics { contentDescription = back }, style = MaterialTheme.typography.headlineMedium)
        }
        if (session != null)
            Column(Modifier.weight(1f)) {
                Text(
                    session.name,
                    Modifier.semantics { heading() },
                    color = Palette.Bright,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleMedium,
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    val card = remember(session, herd) { SessionCard.of(session, herd, false, System.currentTimeMillis()) }
                    StatusText(card)
                    Text(
                        HerdPartition.repoName(session.repoPath),
                        color = Palette.Muted,
                        style = MaterialTheme.typography.labelLarge,
                    )
                }
            }
    }

@Composable
private fun Tabs(connection: ServerConnection, session: Session, herd: HerdData, onOpen: (String) -> Unit) {
    val tabs = SessionTab.of(session)
    var picked by rememberSaveable { mutableStateOf(tabs.first()) }
    SecondaryTabRow(tabs.indexOf(picked), containerColor = Palette.Bg, contentColor = Palette.Amber) {
        for (tab in tabs)
            Tab(
                selected = tab == picked,
                onClick = { picked = tab },
                text = { Text(stringResource(tab.title)) },
                selectedContentColor = Palette.Amber,
                unselectedContentColor = Palette.Muted,
            )
    }
    when (picked) {
        SessionTab.Chat -> ChatView(connection, session, onOpen)
        SessionTab.Activity -> ActivityView(connection, session.id)
        SessionTab.Info -> InfoView(session, herd)
    }
}
