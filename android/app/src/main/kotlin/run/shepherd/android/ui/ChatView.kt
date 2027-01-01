package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.conflate
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import run.shepherd.android.R
import run.shepherd.android.api.models.ActivityEntry
import run.shepherd.android.api.models.Session
import run.shepherd.android.chat.ChatJump
import run.shepherd.android.chat.ChatLog
import run.shepherd.android.chat.ChatState
import run.shepherd.android.chat.ChatTimeline
import run.shepherd.android.chat.ChatTimeline.Kind
import run.shepherd.android.chat.SessionChat
import run.shepherd.android.chat.SteerSend
import run.shepherd.android.chat.TaskReferences
import run.shepherd.android.grants.GrantSituation
import run.shepherd.android.prompts.PromptCard
import run.shepherd.android.prompts.requests
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.task.Attachments

/** The conversation with the agent. It is read again and again only while this is on the screen. */
@Composable
fun ChatView(connection: ServerConnection, chat: SessionChat, session: Session, onOpen: (String) -> Unit) {
    val host = session.host?.instanceId
    val state by chat.state.collectAsStateWithLifecycle()
    val log by rememberLog(connection, session, chat)
    val lifecycle = LocalLifecycleOwner.current
    LaunchedEffect(chat, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            chat.poll(connection.feed.state.mapNotNull { feed -> feed.session(session.id)?.status })
        }
    }
    DisposableEffect(chat) { onDispose(chat::endJump) }
    val openLink = rememberLinkOpener()
    val openInBrowser = { openLink(connection.webAddress(session.id)) }
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val block = feed.herdOf(session.id).blocks[session.id]
    val reachable = feed.machineOf(session.id)?.disconnected != true
    val asks = block.requests()
    val card = remember(block) { PromptCard.of(block) }
    val prompts = remember(connection, session.id, host) { connection.prompts.of(session.id, host) }
    val grants = remember(connection, session.id, host) { connection.grants.of(session.id, host) }
    BoxWithConstraints(Modifier.fillMaxSize()) {
        // The conversation keeps a part of the screen, however long a plan is.
        val promptHeight = maxHeight * 0.6f
        Column {
            if (state.loadProblem != null)
                Column(Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
                    StatusLine(stringResource(R.string.native_ios_chat_load_failed), Palette.Red)
                }
            if (chat.jump?.phase == ChatJump.Phase.Missing) JumpMissed(chat::endJump)
            Box(Modifier.weight(1f).fillMaxWidth()) { Conversation(state, log, chat.jump, onOpen, openInBrowser) }
            HorizontalDivider()
            Column(Modifier.heightIn(max = promptHeight)) {
                GrantSituation.of(feed, session.id)?.let { GrantCards(grants, it) }
                AskView(prompts, asks, openInBrowser, reachable)
                PromptCardView(prompts.prompts, card, openInBrowser, reachable)
            }
            // A reply ends with Enter, which would answer an open dialog.
            Composer(connection, session, chat, state, openInBrowser, enabled = reachable && asks.isEmpty() && card?.takesKeys != true)
        }
    }
}

@Composable
private fun JumpMissed(onClose: () -> Unit) =
    Row(Modifier.fillMaxWidth().background(Palette.Panel).padding(start = 16.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            stringResource(R.string.android_chat_call_missing),
            Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
            color = Palette.Muted,
            style = MaterialTheme.typography.bodySmall,
        )
        TextButton(onClose) { Text(stringResource(R.string.common_close)) }
    }

/** Null until the first one is ready. */
@Composable
private fun rememberLog(connection: ServerConnection, session: Session, chat: SessionChat) =
    produceState<ChatLog?>(null, connection, session.id) {
        val content = chat.state.distinctUntilChanged { old, new -> old.messages == new.messages && old.sent == new.sent }
        val known = connection.feed.state.map { TaskReferences.index(it.herdOf(session.id).sessions, session) - session.desig }
        combine(content, known.distinctUntilChanged(), ChatLog::of).flowOn(Dispatchers.Default).conflate().collect {
            value = it
        }
    }

private sealed interface Line {
    val key: String

    data class Message(val item: ChatLog.Item) : Line {
        override val key
            get() = item.row.id
    }

    data class Waiting(val send: ChatTimeline.Pending) : Line {
        override val key
            get() = "waiting ${send.id}"
    }
}

@Composable
private fun Conversation(state: ChatState, log: ChatLog?, jump: ChatJump?, onOpen: (String) -> Unit, openInBrowser: () -> Unit) {
    // Newest first: the list grows upwards from the text field.
    val lines =
        remember(log) {
            log?.run { items.flatMap { item -> item.before.map(Line::Waiting) + Line.Message(item) } + tail.map(Line::Waiting) }
                .orEmpty()
                .asReversed()
        }
    val list = rememberLazyListState()
    val newest = lines.firstOrNull()
    var shown by remember { mutableStateOf<String?>(null) }
    val target = jump?.takeIf { it.phase == ChatJump.Phase.Found }
    val place = lines.indexOfFirst { it is Line.Message && target != null && it.item.row.has(target.call) }
    LaunchedEffect(target?.request, place >= 0) {
        if (target == null || place < 0) return@LaunchedEffect
        withFrameNanos {}
        // Not at the very edge: what was said around it is the reason to come here.
        list.scrollToItem(place, -list.layoutInfo.viewportSize.height / 3)
    }
    LaunchedEffect(newest?.key) {
        // The list holds on to what it shows, so a new line stays out of sight below it. It does so when it
        // is laid out; scrolling before that has no effect.
        withFrameNanos {}
        val bottom = list.layoutInfo.visibleItemsInfo.firstOrNull()?.key
        if (target == null && shown != null && (bottom == shown || newest is Line.Waiting)) list.scrollToItem(0)
        shown = newest?.key
    }
    val description = stringResource(R.string.session_chat_log)
    LazyColumn(
        Modifier.fillMaxSize().semantics { contentDescription = description },
        list,
        contentPadding = PaddingValues(12.dp),
        reverseLayout = true,
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.Bottom),
    ) {
        items(lines, key = { it.key }, contentType = { (it as? Line.Message)?.item?.row?.kind }) { line ->
            when (line) {
                is Line.Message -> Message(line.item, target?.takeIf { line.item.row.has(it.call) }, onOpen)
                is Line.Waiting ->
                    OperatorText(line.send.text) {
                        Text(
                            stringResource(R.string.native_ios_chat_pending),
                            color = Palette.Muted,
                            style = MaterialTheme.typography.labelMedium,
                        )
                    }
            }
        }
        when {
            log?.unavailable != null ->
                item("unavailable") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        StatusLine(stringResource(R.string.android_chat_unavailable), Palette.Muted)
                        WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
                    }
                }
            state.messages == null -> if (state.loadProblem == null) item("loading") { Loading() }
            log != null && lines.isEmpty() ->
                item("empty") { Text(stringResource(R.string.session_chat_empty), color = Palette.Muted) }
        }
    }
}

@Composable
private fun Message(item: ChatLog.Item, target: ChatJump?, onOpen: (String) -> Unit) =
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        if (item.mark.turn) HorizontalDivider()
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                item.mark.time.orEmpty(),
                Modifier.widthIn(min = 38.dp).padding(top = 2.dp),
                color = Palette.Muted,
                style = MaterialTheme.typography.labelMedium,
            )
            Box(Modifier.weight(1f)) { MessageContent(item, target, onOpen) }
        }
    }

@Composable
private fun MessageContent(item: ChatLog.Item, target: ChatJump?, onOpen: (String) -> Unit) {
    val entry = item.row.entry
    val calls = item.row.calls
    when (item.row.kind) {
        Kind.Assistant -> SelectionContainer { MarkdownView(item.blocks, onOpen = onOpen) }
        Kind.User ->
            if (entry?.initial == true)
                SelectionContainer {
                    MarkdownView(item.blocks, Modifier.background(Palette.Panel).padding(10.dp), onOpen)
                }
            else OperatorText(entry?.text.orEmpty())
        Kind.Steer ->
            Collapsed(stringResource(R.string.session_chat_steer_by, stringResource(steerLabel(entry?.steer)))) {
                Text(entry?.text.orEmpty(), style = MaterialTheme.typography.bodyMedium)
            }
        Kind.Compaction ->
            Collapsed(stringResource(R.string.session_chat_compacted)) {
                Text(entry?.text.orEmpty(), style = MaterialTheme.typography.bodyMedium)
            }
        Kind.Event -> Text("~ ${entry?.text}", color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
        Kind.Tools ->
            Collapsed(
                if (calls.size == 1) stringResource(R.string.chat_tools_one)
                else stringResource(R.string.chat_tools_many, calls.size.toString()),
                openFor = target?.request,
            ) {
                for (call in calls) Call(call, marked = target != null && call.toolUseId == target.call)
            }
    }
}

private fun ChatTimeline.Row.has(call: String?) = calls.any { it.toolUseId == call }

/** [marked]: the operator came here for it. */
@Composable
private fun Call(call: ActivityEntry, marked: Boolean) =
    Column(
        if (marked)
            Modifier.fillMaxWidth()
                .drawBehind { drawRect(Palette.Blue, size = Size(3.dp.toPx(), size.height)) }
                .padding(start = 10.dp)
                .semantics { liveRegion = LiveRegionMode.Polite }
        else Modifier,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        ToolName(call)
        Text(call.summary, color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
    }

/** Something the operator wrote. Not Markdown: it reads as it was typed. */
@Composable
private fun OperatorText(text: String, note: @Composable ColumnScope.() -> Unit = {}) =
    Column(
        Modifier.fillMaxWidth().padding(start = 20.dp),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        SelectionContainer {
            Text(
                text,
                Modifier.background(Palette.Panel2, MaterialTheme.shapes.small).padding(10.dp),
                color = Palette.Bright,
                style = MaterialTheme.typography.bodyMedium,
            )
        }
        note()
    }

/** Opens by itself for each new [openFor]. */
@Composable
private fun Collapsed(title: String, openFor: Int? = null, content: @Composable ColumnScope.() -> Unit) {
    var open by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(openFor) { if (openFor != null) open = true }
    val state = stringResource(if (open) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
    Column {
        Box(
            Modifier.fillMaxWidth()
                .clickable { open = !open }
                .semantics(mergeDescendants = true) { stateDescription = state }
                .heightIn(min = 48.dp),
            contentAlignment = Alignment.CenterStart,
        ) {
            Text(
                "${if (open) "▾" else "▸"} $title",
                Modifier.semantics { contentDescription = title },
                color = Palette.Muted,
                style = MaterialTheme.typography.labelLarge,
            )
        }
        if (open)
            SelectionContainer {
                Column(
                    Modifier.fillMaxWidth().padding(start = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                    content = content,
                )
            }
    }
}

/** What Shepherd typed. A newer server may know more of them. */
private fun steerLabel(steer: String?): Int =
    when (steer) {
        "go" -> R.string.pulse_event_go
        "plan_review" -> R.string.pulse_event_plan_review
        "ci_fix" -> R.string.pulse_event_ci_fix
        "rebase" -> R.string.pulse_event_rebase
        "open_pr" -> R.string.pulse_event_open_pr
        "review" -> R.string.pulse_event_review
        "queue" -> R.string.pulse_event_queue
        "api_retry" -> R.string.pulse_event_api_retry
        else -> R.string.pulse_event_nudge
    }

@Composable
private fun SendFailure(problem: SendProblem, text: String, openInBrowser: () -> Unit) {
    StatusLine(text, Palette.Red)
    // Both ask to look at the agent's prompt, which only the browser shows.
    if (problem == SendProblem.NotSubmitted || problem == SendProblem.NotReached)
        WideButton(stringResource(R.string.native_ios_epic_open_web), onClick = openInBrowser)
}

/** The files of the next reply. Many of them scroll, so that the conversation stays in sight. */
@Composable
private fun Files(chat: SessionChat, editable: Boolean) {
    if (chat.files.rows.isNotEmpty())
        Column(Modifier.heightIn(max = 160.dp).verticalScroll(rememberScrollState())) {
            for (row in chat.files.rows) FileRow(row, editable, { chat.retry(row.id) }) { chat.detach(row.id) }
        }
    if (chat.leftOut > 0)
        StatusLine(
            stringResource(R.string.android_chat_too_many_files, Attachments.MAX_FILES.toString(), chat.leftOut.toString()),
            Palette.Amber,
        )
}

@Composable
private fun Composer(
    connection: ServerConnection,
    session: Session,
    chat: SessionChat,
    state: ChatState,
    openInBrowser: () -> Unit,
    enabled: Boolean,
) {
    val dictations = connection.dictations
    val voice = remember(dictations, session.id) { dictations.of(session.id, { chat.draft }, chat::edit) }
    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        state.sendProblem?.let { problem ->
            SendFailure(problem, problemText(problem), openInBrowser)
        }
        (state.steer?.phase as? SteerSend.Phase.Failed)?.let { SendFailure(it.problem, steerProblemText(it.problem), openInBrowser) }
        SteerBar(connection.steers, dictations, session, state.steer, enabled && !state.busy, chat::steer)
        Files(chat, editable = !state.sending)
        Row(verticalAlignment = Alignment.Bottom) {
            val label = stringResource(R.string.session_chat_input_label)
            AttachMenu(enabled && !state.sending && chat.files.rows.size < Attachments.MAX_FILES, chat::attach)
            OutlinedTextField(
                value = voice.field.value,
                onValueChange = voice.field::edit,
                modifier = Modifier.weight(1f).semantics { contentDescription = label },
                enabled = enabled,
                readOnly = state.sending || voice.active,
                placeholder = { Text(stringResource(R.string.session_chat_placeholder)) },
                maxLines = 5,
            )
        }
        DictationBar(dictations, voice, enabled = enabled && !state.sending) {
            if (state.sending) {
                // Resuming a stopped session can take a while.
                val sending = stringResource(R.string.settings_loading)
                Box(Modifier.size(64.dp, 56.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp).semantics { contentDescription = sending })
                }
            } else
                TextButton(
                    chat::send,
                    Modifier.heightIn(min = 56.dp),
                    // The state is read for a steer under way, which the chat's own properties don't announce.
                    enabled = enabled && !voice.active && !state.busy && chat.canSend,
                ) {
                    Text(stringResource(R.string.assistant_chat_send))
                }
        }
    }
}
