package run.shepherd.android.prompts

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.BlockPrompt
import run.shepherd.android.server.AnswerOutcome

/** The answers to one session's prompts. Used on the main thread, so a second tap comes too late. */
class PromptAnswer(
    private val send: suspend (promptId: String, option: Int) -> AnswerOutcome,
    private val scope: CoroutineScope,
) {
    /** What needs saying about the last answer. */
    var notice by mutableStateOf<AnswerOutcome?>(null)
        private set

    var sending by mutableStateOf(false)
        private set

    /** The last answer arrived. Until it was seen or the next prompt comes. */
    var delivered by mutableStateOf(false)
        private set

    private var answered by mutableStateOf<BlockPrompt?>(null)
    private var settled by mutableStateOf(false)

    /** Whether its options still take a tap. */
    fun isOpen(prompt: BlockPrompt): Boolean = !sending && !(settled && answered?.id == prompt.id)

    fun answer(prompt: BlockPrompt, option: Int) {
        if (!isOpen(prompt)) return
        sending = true
        notice = null
        delivered = false
        answered = prompt
        scope.launch {
            val outcome = send(prompt.id, option)
            sending = false
            // The server takes one answer per id, so trying again after a lost one is safe.
            settled = outcome in SETTLED
            delivered = outcome == AnswerOutcome.Delivered
            notice = outcome.takeIf { it != AnswerOutcome.Delivered }
        }
    }

    /** Call it with every new prompt. The notice goes, unless the prompt it is about is still there. */
    fun sync(prompt: BlockPrompt) {
        val before = answered ?: return
        if (sending || prompt.id == before.id) return
        delivered = false
        val stayed = notice in STILL_OPEN && prompt.text == before.text
        if (!stayed) notice = null
    }

    fun clearNotice() {
        notice = null
        delivered = false
    }

    private companion object {
        val SETTLED =
            setOf(AnswerOutcome.Delivered, AnswerOutcome.Unverified, AnswerOutcome.Stale, AnswerOutcome.SessionGone)

        /** After these the server announces the same prompt under a new id. */
        val STILL_OPEN = setOf(AnswerOutcome.Unverified, AnswerOutcome.TerminalUnreachable)
    }
}
