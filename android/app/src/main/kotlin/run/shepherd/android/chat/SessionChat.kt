package run.shepherd.android.chat

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.UUID
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SessionApi
import run.shepherd.android.task.Attachment
import run.shepherd.android.task.Attachments
import run.shepherd.android.task.PickedFile
import run.shepherd.android.task.UploadState

/** How the last saved steer went. [id] is null for one from before the app ended. */
data class SteerSend(val id: String?, val phase: Phase) {
    sealed interface Phase {
        data object Sending : Phase

        /** Shown for a moment. */
        data object Sent : Phase

        data class Failed(val problem: SendProblem) : Phase
    }
}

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
    val steer: SteerSend? = null,
) {
    /** A reply or a steer is on its way. Both are typed into the same prompt, so there is one at a time. */
    val busy: Boolean
        get() = sending || steer?.phase == SteerSend.Phase.Sending

    val waiting: List<ChatTimeline.Pending>
        get() = sent.filter { it.echoTs == null }
}

/**
 * One session's conversation, draft, attached files and sends (`IOSChatModel.swift`). It outlives the screen, so a send
 * that is under way ends in the session it belongs to. Everything happens on the main thread.
 */
class SessionChat(
    private val read: suspend () -> SessionMessages,
    private val reply: suspend (String) -> SendProblem?,
    saved: SavedChat,
    private val save: (SavedChat) -> Unit,
    /** Opens the attached files; the callback gets every change to them. */
    openFiles: (List<Attachment>, (List<Attachment>) -> Unit) -> Attachments,
    private val scope: CoroutineScope,
    private val now: () -> Long,
) {
    private val mutableState =
        MutableStateFlow(
            ChatState(
                sent = saved.waiting.filter { now() - it.at < KEEP_WAITING.inWholeMilliseconds },
                sendProblem = saved.unconfirmed?.let { SendProblem.Unconfirmed },
                steer = saved.unconfirmedSteer?.let { SteerSend(null, SteerSend.Phase.Failed(SendProblem.Unconfirmed)) },
            )
        )
    val state: StateFlow<ChatState> = mutableState.asStateFlow()

    /** Snapshot state, since a text field that waits for a flow loses characters. */
    var draft by mutableStateOf(saved.draft)
        private set

    /** The send that may have arrived. */
    private var unconfirmed = saved.unconfirmed

    /** The steer that may have arrived. */
    private var unconfirmedSteer = saved.unconfirmedSteer

    private var kept = saved.attachments

    /** Change them through [attach], [detach] and [retry]. */
    val files: Attachments =
        openFiles(saved.attachments) {
            kept = it
            save()
        }

    /** Ends with the chat's screen or the operator's next message. */
    var jump by mutableStateOf<ChatJump?>(null)
        private set

    private var jumps = 0

    fun show(call: String?) {
        jump = ChatJump(call, ++jumps, ChatJump.Phase.Looking).lookIn(state.value.messages, fresh = false)
    }

    fun endJump() {
        jump = null
    }

    /** How many files were left out of the last selection because there were too many. */
    var leftOut by mutableStateOf(0)
        private set

    /** An upload that is under way or failed holds the reply back. */
    val canSend: Boolean
        get() =
            !state.value.busy &&
                files.rows.none { it.pending || it.state is UploadState.Failed } &&
                (draft.isNotBlank() || files.rows.isNotEmpty())

    fun edit(text: String) {
        draft = text
        save()
    }

    fun attach(picked: List<PickedFile>) {
        if (!state.value.sending && picked.isNotEmpty()) leftOut = files.add(picked)
    }

    fun detach(id: String) {
        if (state.value.sending) return
        leftOut = 0
        files.remove(id)
    }

    fun retry(id: String) {
        if (!state.value.sending) files.retry(id)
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
            jump = jump?.lookIn(messages, fresh = true)
            reconcile()
        } catch (e: ServerProblemException) {
            mutableState.value = mutableState.value.copy(loadProblem = e.problem)
        }
    }

    fun send() {
        val typed = draft
        if (!canSend) return
        endJump()
        val sent = files.rows.map { it.file }
        val send = pending(ReplyText.of(typed, sent))
        mutableState.value = state.value.copy(sending = true, sendProblem = null, steer = null)
        leftOut = 0
        // Saved first: if the app ends now, the message may be on its way.
        unconfirmed = send
        unconfirmedSteer = null
        save()
        scope.launch {
            val problem = reply(send.text)
            val after = mutableState.value
            if (problem == null) {
                if (draft == typed) draft = ""
                for (file in sent) files.remove(file.id)
            }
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

    private fun pending(text: String): ChatTimeline.Pending {
        val newest =
            state.value.messages?.let { all ->
                maxOf(all.messages.maxOfOrNull { it.ts } ?: 0, all.tools?.maxOfOrNull { it.ts } ?: 0)
            }
        return ChatTimeline.Pending(text, now(), newest)
    }

    /**
     * Sends a saved steer (`echoSteer` and `SteerSendState` in Swift). It shows as waiting at once and is taken
     * back if it fails. Draft and files stay as they are.
     */
    fun steer(steer: ComposeSteer) {
        val before = state.value
        if (before.busy || steer.text.isBlank()) return
        endJump()
        val send = pending(steer.text.trim())
        mutableState.value = before.copy(sent = before.sent + send, steer = SteerSend(steer.id, SteerSend.Phase.Sending))
        // Saved first, as with a reply.
        unconfirmedSteer = send
        save()
        scope.launch {
            val problem = reply(send.text)
            unconfirmedSteer = send.takeIf { problem?.mayHaveArrived == true }
            val after = mutableState.value
            val phase = if (problem == null) SteerSend.Phase.Sent else SteerSend.Phase.Failed(problem)
            val outcome = SteerSend(steer.id, phase)
            mutableState.value =
                after.copy(
                    sent = if (problem == null) after.sent else after.sent.filter { it.id != send.id },
                    steer = outcome,
                )
            reconcile()
            if (problem != null) return@launch
            delay(SHOW_SENT)
            // A newer one has its own time. Identity, since the same steer may have been sent again.
            if (mutableState.value.steer === outcome) mutableState.value = mutableState.value.copy(steer = null)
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
            unconfirmed = null
            val carried = files.rows.map { it.file }.filter { file -> file.path?.let { it in open.text } == true }
            if (ReplyText.of(draft, carried) == open.text) draft = ""
            for (file in carried) files.remove(file.id)
        }
        val steer = unconfirmedSteer.takeIf { !before.busy }
        val steerArrived = steer != null && ChatTimeline.arrived(steer, entries, sent)
        if (steerArrived) unconfirmedSteer = null
        mutableState.value =
            before.copy(
                sent = sent,
                sendProblem = if (arrived) null else before.sendProblem,
                steer = if (steerArrived) null else before.steer,
            )
        save()
    }

    private fun save() {
        // A steer under way isn't known to be sent, so it is kept as unconfirmed only.
        val waiting = state.value.waiting.filter { it.id != unconfirmedSteer?.id }
        save(SavedChat(draft, waiting, unconfirmed, kept, unconfirmedSteer))
    }

    private companion object {
        /** After this, a saved send that never turned up in the transcript was logged differently. */
        val KEEP_WAITING = 24.hours

        val SHOW_SENT = 1500.milliseconds
    }
}

/** The chats of one server, each kept once it was opened. */
class SessionChats(
    private val server: UUID,
    private val api: (host: String?) -> SessionApi,
    private val store: ChatStore,
    /** Every session there is, once that is known. */
    private val listed: suspend () -> List<String>,
    /** On the main thread. */
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
) {
    private val chats = mutableMapOf<Pair<String, String?>, SessionChat>()

    init {
        scope.launch { deleteLeftFiles() }
    }

    /** Deletes the files of sessions that are gone. They can be large, and nothing else would. */
    private suspend fun deleteLeftFiles() {
        // Before asking for the sessions, so that one that is new by then can't lose its files.
        val there = withContext(io) { store.files.all(server) }
        if (there.isEmpty()) return
        val sessions = listed()
        val used = (sessions + chats.keys.map { it.first }).mapTo(mutableSetOf()) { store.files.of(server, it) }
        withContext(io) { for (dir in there) if (dir !in used) dir.deleteRecursively() }
    }

    /** [host]: the machine a mirrored session runs on. */
    fun of(session: String, host: String? = null): SessionChat =
        chats.getOrPut(session to host) {
            val api = api(host)
            SessionChat(
                read = { api.messages(session) },
                reply = { api.reply(session, it) },
                saved = store.load(server, session),
                save = { store.save(server, session, it) },
                openFiles = { files, onChange ->
                    Attachments(
                        saved = files,
                        dir = store.files.of(server, session),
                        upload = { file, name, type, onProgress -> api.upload(session, file, name, type, onProgress) },
                        onChange = onChange,
                        scope = scope,
                        io = io,
                        now = System::currentTimeMillis,
                        newId = { UUID.randomUUID().toString() },
                    )
                },
                scope = scope,
                now = System::currentTimeMillis,
            )
        }
}
