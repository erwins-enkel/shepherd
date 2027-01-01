package run.shepherd.android.chat

import java.io.File
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.api.models.AgentMessage
import run.shepherd.android.api.models.SessionMessages
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.server.SendProblem
import run.shepherd.android.task.Attachments

/** A chat whose server is scripted. */
@OptIn(ExperimentalCoroutinesApi::class)
abstract class ChatTestCase {
    @get:Rule val folder = TemporaryFolder()

    private var ids = 0
    protected var upload: suspend (File) -> String = { "/w/.shepherd-uploads/${it.name}" }
    protected val status = MutableStateFlow(SessionStatus.idle)
    protected var reads = 0
    protected var answer: suspend () -> SessionMessages = { messages() }
    protected val replies = mutableListOf<String>()
    protected var outcome: suspend () -> SendProblem? = { null }
    protected var saved = SavedChat()
    protected var clock = 100_000L

    protected fun messages(vararg all: AgentMessage) = SessionMessages(all.toList(), false, null, null)

    protected fun TestScope.chat(from: SavedChat = SavedChat()) =
        SessionChat(
            read = {
                reads++
                answer()
            },
            reply = {
                replies += it
                outcome()
            },
            saved = from,
            save = { saved = it },
            openFiles = { files, onChange ->
                Attachments(
                    saved = files,
                    dir = File(folder.root, "files"),
                    upload = { file, _, _, _ -> upload(file) },
                    onChange = onChange,
                    scope = backgroundScope,
                    io = StandardTestDispatcher(testScheduler),
                    now = { clock },
                    newId = { "file${++ids}" },
                )
            },
            scope = backgroundScope,
            now = { clock },
        )

    /** One read, then the poll ends. */
    protected fun TestScope.read(chat: SessionChat, vararg all: AgentMessage) {
        answer = { messages(*all) }
        val poll = launch { chat.poll(status) }
        runCurrent()
        poll.cancel()
        runCurrent()
    }

    protected fun TestScope.send(chat: SessionChat, text: String) {
        chat.edit(text)
        chat.send()
        runCurrent()
    }

    protected fun SessionChat.waiting() = state.value.waiting.map { it.text }
}
