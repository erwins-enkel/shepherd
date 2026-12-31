package run.shepherd.android.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.UUID
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SessionApi

data class ChatState(
    /** Null until they were read once. */
    val messages: SessionMessages? = null,
    /** Why the last read failed; [messages] are then the ones from before. */
    val loadProblem: ServerProblem? = null,
    /** What this phone sent, settled sends included. */
    val sent: List<ChatTimeline.Pending> = emptyList(),
    val sending: Boolean = false,
    /** Why the draft is still there. */
    val sendProblem: SendProblem? = null,
) {
    val waiting: List<ChatTimeline.Pending>
        get() = sent.filter { it.echoTs == null }
}

/**
 * One session's conversation, draft and sends (`IOSChatModel.swift`). It outlives the screen, so a send
 * that is under way ends in the session it belongs to. Everything happens on the main thread.
 */
class SessionChat(
    private val read: suspend () -> SessionMessages,
    private val reply: suspend (String) -> SendProblem?,
    saved: SavedChat,
    private val save: (SavedChat) -> Unit,
    private val scope: CoroutineScope,
    private val now: () -> Long,
) {
    private val mutableState =
        MutableStateFlow(
            ChatState(
                sent = saved.waiting.filter { now() - it.at < KEEP_WAITING.inWholeMilliseconds },
                sendProblem = saved.unconfirmed?.let { SendProblem.Unconfirmed },
            )
        )
    val state: StateFlow<ChatState> = mutableState.asStateFlow()

    /** Snapshot state, since a text field that waits for a flow loses characters. */
    var draft by mutableStateOf(saved.draft)
        private set

    /** The send that may have arrived. */
    private var unconfirmed = saved.unconfirmed

    fun edit(text: String) {
        draft = text
        save()
    }

    /** Reads the conversation again and again until it is cancelled, and at once when [status] changes. */
    suspend fun poll(status: Flow<SessionStatus>) =
        status.distinctUntilChanged().collectLatest {
            while (true) {
                load()
                delay(if (it == SessionStatus.running) 2.seconds else 8.seconds)
            }
        }

    private suspend fun load() {
        try {
            val messages = read()
            mutableState.value = mutableState.value.copy(messages = messages, loadProblem = null)
            reconcile()
        } catch (e: ServerProblemException) {
            mutableState.value = mutableState.value.copy(loadProblem = e.problem)
        }
    }

    fun send() {
        val typed = draft
        val before = state.value
        if (before.sending || typed.isBlank()) return
        val newest =
            before.messages?.let { all -> maxOf(all.messages.maxOfOrNull { it.ts } ?: 0, all.tools?.maxOfOrNull { it.ts } ?: 0) }
        val send = ChatTimeline.Pending(typed.trim(), now(), newest)
        mutableState.value = before.copy(sending = true, sendProblem = null)
        // Saved first: if the app ends now, the message may be on its way.
        unconfirmed = send
        save()
        scope.launch {
            val problem = reply(send.text)
            val after = mutableState.value
            if (problem == null && draft == typed) draft = ""
            unconfirmed = send.takeIf { problem?.mayHaveArrived == true }
            mutableState.value =
                after.copy(
                    sending = false,
                    sendProblem = problem,
                    sent = if (problem == null) after.sent + send else after.sent,
                )
            reconcile()
        }
    }

    /** Looks for the sends in the transcript. */
    private fun reconcile() {
        val before = mutableState.value
        val entries = ChatTimeline.entries(before.messages?.messages.orEmpty())
        val sent = ChatTimeline.settle(before.sent, entries)
        val open = unconfirmed.takeIf { !before.sending }
        val arrived = open != null && ChatTimeline.arrived(open, entries, sent)
        if (arrived) {
            if (draft.trim() == open.text) draft = ""
            unconfirmed = null
        }
        mutableState.value = before.copy(sent = sent, sendProblem = if (arrived) null else before.sendProblem)
        save()
    }

    private fun save() = save(SavedChat(draft, state.value.waiting, unconfirmed))

    private companion object {
        /** After this, a saved send that never turned up in the transcript was logged differently. */
        val KEEP_WAITING = 24.hours
    }
}

/** The chats of one server, each kept once it was opened. */
class SessionChats(
    private val server: UUID,
    private val api: SessionApi,
    private val store: ChatStore,
    /** On the main thread. */
    private val scope: CoroutineScope,
) {
    private val chats = mutableMapOf<String, SessionChat>()

    fun of(session: String): SessionChat =
        chats.getOrPut(session) {
            SessionChat(
                read = { api.messages(session) },
                reply = { api.reply(session, it) },
                saved = store.load(server, session),
                save = { store.save(server, session, it) },
                scope = scope,
                now = System::currentTimeMillis,
            )
        }
}
