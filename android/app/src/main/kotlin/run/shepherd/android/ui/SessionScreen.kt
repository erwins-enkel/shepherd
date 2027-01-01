package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SecondaryScrollableTabRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.Departure
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.chat.SessionChat
import run.shepherd.android.herd.GoalChip
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.server.ServerConnection

enum class SessionTab(@StringRes val title: Int) {
    Chat(R.string.viewport_chat_tab),
    Plan(R.string.planpanel_env_plan),
    Activity(R.string.native_detail_tab_activity),
    PullRequest(R.string.native_detail_tab_git),
    Info(R.string.native_ios_detail_info);

    companion object {
        /** A clean terminal is a bare shell: it has no agent to chat with. */
        fun of(session: Session, gate: PlanGate?): List<SessionTab> =
            entries.filter {
                when (it) {
                    Chat -> session.terminal != true
                    Plan -> session.planPhase != null || gate != null
                    else -> true
                }
            }

        /** What a session opens on. */
        fun first(session: Session, gate: PlanGate?): SessionTab =
            of(session, gate).let { tabs -> if (Plan in tabs && PlanGateChip.opensPlan(session, gate)) Plan else tabs.first() }
    }
}

/** One session. [onOpen] opens another one that this one mentions, [onReplaced] the one that took its place. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SessionScreen(
    connection: ServerConnection,
    id: String,
    onBack: () -> Unit,
    onOpen: (String) -> Unit,
    onReplaced: (String) -> Unit,
) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val session = feed.session(id)
    val machine = feed.machineOf(id)
    val herd = feed.herdOf(id)
    val identity by connection.identity.state.collectAsStateWithLifecycle()
    val instance = machine?.host?.instanceId ?: identity?.instance
    val problem = feed.problem
    LifecycleResumeEffect(connection, id, instance) {
        connection.push.opened(id, instance)
        onPauseOrDispose { connection.push.closed(id) }
    }
    // Once the session has ended the list doesn't say any more where it was, and its actions still say what became of it.
    val lastHost = remember(connection, id) { arrayOfNulls<String>(1) }
    if (session != null) lastHost[0] = session.host?.instanceId
    val actions = connection.actions.of(id, lastHost[0])
    LaunchedEffect(actions) { actions.enter() }
    OnLeave(actions, actions::leave)
    val listed = remember(feed, id) { PrSituation.of(feed, id, System.currentTimeMillis()) }
    val pullRequest = listed?.let(actions::ruled)
    var menuOpen by rememberSaveable { mutableStateOf(false) }
    // Only what is still on the screen takes the operator elsewhere.
    LaunchedEffect(actions.departure) {
        val departure = actions.departure ?: return@LaunchedEffect
        actions.departure = null
        when (departure) {
            Departure.Ended -> onBack()
            is Departure.Replaced -> onReplaced(departure.id)
        }
    }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Header(session, herd, onBack) {
                val situation = ActionSituation.of(feed, id, System.currentTimeMillis())
                if (situation != null) ActionMenu(actions, situation, menuOpen) { menuOpen = it }
            }
            // The error below says the same with more detail.
            if (feed.loaded || problem == null) ConnectionLine(connection.profile.name, freshness(feed))
            // An open menu or sheet shows it itself.
            if (!menuOpen && actions.sheet == null)
                ActionOutcome(actions, Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            when {
                session != null -> {
                    val host = session.host?.instanceId
                    val chat = remember(connection, id, host) { connection.chats.of(id, host) }
                    Strips {
                        session.providerHandoff?.let { HandoffStrip(it) }
                        machine?.let { MachineLine(it) }
                        QueueBar(connection, id)
                        // While something is being typed, the conversation needs the space.
                        if (pullRequest != null && !WindowInsets.isImeVisible) PullRequestBar(actions, pullRequest, chat::show)
                        if (pullRequest != null && !WindowInsets.isImeVisible) PulseStrip(actions, pullRequest, herd)
                        if (!WindowInsets.isImeVisible)
                            CodexSpeedStrip(connection, session, herd.activity[id]?.codexSpeedObserved, feed.live)
                    }
                    Tabs(connection, chat, actions, session, herd, onOpen)
                }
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
    if (session != null) ActionSheets(actions, session, pullRequest)
}

/** What is said about the session above its tabs. It scrolls before it takes the conversation's place, sooner with a large font. */
@Composable
private fun Strips(content: @Composable ColumnScope.() -> Unit) {
    val density = LocalDensity.current
    val window = LocalWindowInfo.current.containerDpSize.height
    Column(Modifier.heightIn(max = window * 0.4f / density.fontScale.coerceIn(1f, 2f)).verticalScroll(rememberScrollState()), content = content)
}

@Composable
private fun Header(session: Session?, herd: HerdData, onBack: () -> Unit, menu: @Composable () -> Unit) =
    Row(Modifier.fillMaxWidth().padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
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
                    GoalChip.of(session)?.let { Goal(it) }
                }
            }
        menu()
    }

@Composable
private fun Goal(goal: GoalChip) {
    var explained by rememberSaveable { mutableStateOf(false) }
    val description = text(goal.description)
    Text(
        text(goal.label),
        Modifier.clickable(role = Role.Button) { explained = true }.semantics { contentDescription = description },
        color = Palette.Muted,
        style = MaterialTheme.typography.labelLarge,
    )
    if (explained) ExplanationSheet(goal.explanation) { explained = false }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Tabs(
    connection: ServerConnection,
    chat: SessionChat,
    actions: SessionActions,
    session: Session,
    herd: HerdData,
    onOpen: (String) -> Unit,
) {
    val gate = herd.planGates[session.id]
    val tabs = SessionTab.of(session, gate)
    // Chosen once: a plan that starts waiting later doesn't take the screen away.
    var chosen by rememberSaveable { mutableStateOf(SessionTab.first(session, gate)) }
    LaunchedEffect(chat.jump?.request) { if (chat.jump != null) chosen = SessionTab.Chat }
    val picked = chosen.takeIf { it in tabs } ?: tabs.first()
    SecondaryScrollableTabRow(
        tabs.indexOf(picked),
        containerColor = Palette.Bg,
        contentColor = Palette.Amber,
        edgePadding = 0.dp,
        minTabWidth = 72.dp,
    ) {
        for (tab in tabs)
            Tab(
                selected = tab == picked,
                onClick = { chosen = tab },
                text = { Text(stringResource(tab.title), maxLines = 1) },
                selectedContentColor = Palette.Amber,
                unselectedContentColor = Palette.Muted,
            )
    }
    when (picked) {
        SessionTab.Chat -> {
            if (!WindowInsets.isImeVisible && session.status != SessionStatus.archived) ProgressLine(actions, session, herd)
            ChatView(connection, chat, session, onOpen)
        }
        SessionTab.Plan -> PlanView(connection, session.id, onOpen)
        SessionTab.Activity -> ActivityView(connection, session.id, session.host?.instanceId, chat::show)
        SessionTab.PullRequest -> PullRequestView(actions.panel, session, herd.git[session.id])
        SessionTab.Info -> InfoView(connection, session, herd)
    }
}
