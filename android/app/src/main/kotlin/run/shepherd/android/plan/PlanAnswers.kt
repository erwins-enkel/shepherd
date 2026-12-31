package run.shepherd.android.plan

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.api.models.VisualBlockQuestionForm
import run.shepherd.android.prompts.QuestionForm
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/**
 * The answers to the question forms of one session's plan. The server records them before it delivers
 * them, so an answer that was recorded in any way is never sent again.
 */
class PlanAnswers(
    private val id: String,
    private val server: PlanServer,
    private val current: () -> PlanSituation?,
    private val refresh: () -> Unit,
    private val scope: CoroutineScope,
) {
    enum class Status {
        Open,

        /** The last attempt was refused or never left. The answers are kept. */
        Failed,
        Sending,
        Delivered,

        /** Recorded, and the server is still delivering. */
        Pending,

        /** Recorded, and the planner didn't get it. */
        Undelivered,

        /** Recorded. Nothing says whether the planner got it. */
        Recorded,

        /** No answer came back, and the server is being asked what it recorded. */
        Checking,

        /** No answer came back, and it isn't known what the server recorded. */
        Unconfirmed,

        /** The app can't answer this one; the planner's terminal can. */
        Legacy;

        val editable
            get() = this == Open || this == Failed
    }

    private val statuses = mutableStateMapOf<String, Status>()
    /** The questions each block was last sent with. */
    private val sent = mutableMapOf<String, List<String>>()
    private val forms = mutableMapOf<Pair<String, List<String>>, QuestionForm>()

    /** The block whose answers the operator is asked to confirm. */
    var confirming by mutableStateOf<VisualBlockQuestionForm?>(null)
        private set

    fun status(block: VisualBlockQuestionForm, gate: PlanGate?): Status {
        val own = statuses[block.id]
        val answered = own?.editable != false && open(block, gate).isEmpty()
        return when {
            !VERSIONED.matches(block.id) -> Status.Legacy
            answered && (gate?.manualDelivery != null || gate?.decisionDelivery != null) -> Status.Undelivered
            answered -> Status.Recorded
            else -> own ?: Status.Open
        }
    }

    /** The questions without an answer on the server. The draft outlives the screen. */
    fun form(block: VisualBlockQuestionForm, gate: PlanGate?): QuestionForm {
        val open = open(block, gate)
        return forms.getOrPut(block.id to open.map { it.id }) { QuestionForm.of(block.id, open) }
    }

    private fun open(block: VisualBlockQuestionForm, gate: PlanGate?) =
        block.questions.filter { key(block, it.id) !in gate?.answeredQuestionKeys.orEmpty() }

    fun canSend(block: VisualBlockQuestionForm, now: PlanSituation): Boolean =
        now.writable &&
            now.planning &&
            !now.reviewing &&
            status(block, now.gate).editable &&
            PlanBlock.of(now.gate?.blocks).any { it is PlanBlock.Form && it.block.id == block.id } &&
            form(block, now.gate).complete

    fun ask(block: VisualBlockQuestionForm) {
        if (current()?.let { canSend(block, it) } == true) confirming = block
    }

    fun cancel() {
        confirming = null
    }

    fun confirm() {
        val block = confirming ?: return
        confirming = null
        val now = current() ?: return
        if (!canSend(block, now)) return
        val answers = form(block, now.gate).answers()
        statuses[block.id] = Status.Sending
        sent[block.id] = answers.map { it.questionId }
        scope.launch {
            when (val result = server.answer(id, answers)) {
                is Written.Done ->
                    statuses[block.id] =
                        when {
                            result.value.delivered -> Status.Delivered
                            result.value.deliveryPending == true -> Status.Pending
                            else -> Status.Undelivered
                        }
                is Written.Refused -> {
                    statuses[block.id] = Status.Failed
                    refresh()
                }
                Written.Offline -> statuses[block.id] = Status.Failed
                Written.Lost -> check(block)
            }
        }
    }

    fun checkAgain(block: VisualBlockQuestionForm) {
        if (statuses[block.id] == Status.Unconfirmed) scope.launch { check(block) }
    }

    /** Only the server knows whether a lost answer was recorded. Until it says no, nothing is sent again. */
    private suspend fun check(block: VisualBlockQuestionForm) {
        statuses[block.id] = Status.Checking
        val gate =
            try {
                server.gates()[id]
            } catch (_: ServerProblemException) {
                null
            }
        val keys = gate?.answeredQuestionKeys.orEmpty()
        statuses[block.id] =
            when {
                gate == null -> Status.Unconfirmed
                sent[block.id].orEmpty().any { key(block, it) in keys } -> Status.Recorded
                else -> Status.Failed
            }
        refresh()
    }

    private companion object {
        /** The server takes answers only for these. */
        val VERSIONED = Regex("pq1-[a-f0-9]{60}")

        fun key(block: VisualBlockQuestionForm, question: String) = "${block.id} $question"
    }
}
