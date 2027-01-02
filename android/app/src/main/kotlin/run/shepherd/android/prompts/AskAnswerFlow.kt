package run.shepherd.android.prompts

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.server.AnswerOutcome

/**
 * One session's questions across its open requests (`AskAnswerFlow.swift`). The sheet opens once per
 * request, since closing it is a decision that a repeated block must not undo, and it closes when its
 * request leaves. An answer outlives the sheet, so its progress and outcome live here.
 */
class AskAnswerFlow(private val send: suspend (toolUseId: String, answers: List<RawAnswer>) -> AnswerOutcome) {
    /** How the last answer went. A null [outcome] means it is still on its way. */
    data class Status(val toolUseId: String, val outcome: AnswerOutcome?)

    /** The request whose sheet is open. */
    var presented by mutableStateOf<String?>(null)
        private set

    var status by mutableStateOf<Status?>(null)
        private set

    private val seen = mutableSetOf<String>()

    /** What became of each request's answer; null while it is on its way. */
    private val outcomes = mutableStateMapOf<String, AnswerOutcome?>()
    private val forms = mutableMapOf<String, QuestionForm>()

    /** Call it when the chat appears and whenever the open requests change. */
    fun sync(asks: List<PendingAsk>) {
        val open = asks.mapTo(mutableSetOf()) { it.toolUseId }
        prune(asks)
        val fresh = asks.filter { seen.add(it.toolUseId) && isOpen(it) }.map { it.toolUseId }
        if (presented !in open) presented = null
        val first = fresh.firstOrNull() ?: return
        // A new question makes the outcome of one that is gone stale.
        if (status?.let { it.outcome != null && it.toolUseId !in open } == true) status = null
        // Never swap the request the operator is answering.
        if (presented == null) presented = first
    }

    /** For a place that shows the requests but never opens the sheet by itself: forgets those that are gone. */
    fun prune(asks: List<PendingAsk>) {
        val open = asks.mapTo(mutableSetOf()) { it.toolUseId }
        forms.keys.retainAll(open)
        outcomes.keys.filter { it !in open && !isSending(it) }.forEach(outcomes::remove)
    }

    /** Answers a request of one single choice with its [option]. */
    suspend fun choose(ask: PendingAsk, option: Int) {
        if (!isOpen(ask)) return
        val form = form(ask)
        form.choose(form.questions.single(), option)
        submit(ask)
    }

    /** The requests to offer: not the delivered ones, nor those whose answer is on its way. */
    fun open(asks: List<PendingAsk>): List<PendingAsk> = asks.filter(::isOpen)

    /** The request a sheet was opened for, never another one. Null once it is answered or gone. */
    fun stillOpen(asks: List<PendingAsk>, toolUseId: String): PendingAsk? = open(asks).firstOrNull { it.toolUseId == toolUseId }

    private fun isOpen(ask: PendingAsk) =
        !isSending(ask.toolUseId) && outcomes[ask.toolUseId] != AnswerOutcome.Delivered

    fun reopen(ask: PendingAsk) {
        if (isOpen(ask)) presented = ask.toolUseId
    }

    fun dismiss() {
        presented = null
    }

    /** Why this request is still open after an answer, shown before the operator sends another. */
    fun warning(ask: PendingAsk): AnswerOutcome? = outcomes[ask.toolUseId]?.takeIf { it != AnswerOutcome.Delivered }

    /** Kept per request, so closing the sheet keeps the answers. */
    fun form(ask: PendingAsk): QuestionForm = forms.getOrPut(ask.toolUseId) { QuestionForm(ask) }

    fun isSending(toolUseId: String): Boolean = toolUseId in outcomes && outcomes[toolUseId] == null

    suspend fun submit(ask: PendingAsk) {
        val id = ask.toolUseId
        val form = form(ask)
        if (!form.complete || !isOpen(ask)) return
        val answers = form.answers()
        presented = null
        outcomes[id] = null
        status = Status(id, null)
        val outcome = send(id, answers)
        outcomes[id] = outcome
        // A delivered answer leaves the line to one that is still on its way; a warning doesn't.
        val other = outcomes.keys.filter(::isSending).minOrNull()
        status = if (outcome == AnswerOutcome.Delivered && other != null) Status(other, null) else Status(id, outcome)
    }

    fun clearStatus() {
        if (status?.outcome != null) status = null
    }
}
