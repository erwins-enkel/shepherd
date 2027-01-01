package run.shepherd.android.plan

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.BuildStep
import run.shepherd.android.api.models.BuildStepStatus
import run.shepherd.android.dictation.WritingField
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.PlanServer
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.Written

/** One session's build queue and the operator's changes to it (`MergeModel.swift`). Used on the main thread. */
class SessionQueue(
    private val id: String,
    private val server: PlanServer,
    /** Null when it was delivered. */
    private val steer: suspend (String) -> SendProblem?,
    private val current: () -> PlanSituation?,
    private val refresh: () -> Unit,
    private val scope: CoroutineScope,
) {
    /** The step being written. [step] is null for a new one. */
    data class Draft(val step: String?, val title: String, val detail: String)

    /** The answer to a change, until the session list hears of the queue again after [news]. */
    private data class Answer(val news: Long, val queue: BuildQueue)

    private var answer by mutableStateOf<Answer?>(null)

    var draft by mutableStateOf<Draft?>(null)
        private set

    /** Tells a draft from the ones before it. */
    var writing = 0
        private set

    var busy by mutableStateOf(false)
        private set

    var notice by mutableStateOf<Words?>(null)
        private set

    var problem by mutableStateOf<SendProblem?>(null)
        private set

    /** The approval whose start signal was sent. */
    private var started by mutableStateOf<BuildQueue?>(null)

    /** Null when the session has no queue. */
    fun rules(now: PlanSituation): QueueRules? {
        val queue = answer?.takeIf { it.news == now.queueNews }?.queue ?: now.queue ?: return null
        return QueueRules.of(now, queue)
    }

    fun canStart(now: PlanSituation, rules: QueueRules): Boolean =
        rules.canStart && !busy && now.steerLock == null && started != rules.queue

    fun write(step: BuildStep?) {
        writing++
        draft = Draft(step?.id, step?.title.orEmpty(), step?.detail.orEmpty())
        notice = null
    }

    fun edit(title: String, detail: String) {
        draft = draft?.copy(title = title, detail = detail)
    }

    /** The detail of the draft being written now. What is dictated late doesn't get into another one. */
    fun detail(): WritingField {
        val mine = writing
        return WritingField({ draft?.takeIf { writing == mine }?.detail.orEmpty() }) { text ->
            if (writing == mine) draft = draft?.copy(detail = text)
        }
    }

    fun discard() {
        if (!busy) draft = null
    }

    /** Keeps the draft unless the server took it. */
    fun saveDraft() {
        val draft = draft ?: return
        if (!QueueRules.valid(draft.title, draft.detail)) return
        val title = draft.title.trim()
        change(done = { this.draft = null }) { steps ->
            when {
                draft.step == null && steps.size >= QueueRules.MAX_STEPS -> null
                draft.step == null ->
                    // The server gives it its id.
                    steps + BuildStep("", title, draft.detail, BuildStepStatus.pending, steps.size.toLong())
                steps.none { it.id == draft.step } -> null
                else -> steps.map { if (it.id == draft.step) it.copy(title = title, detail = draft.detail) else it }
            }
        }
    }

    fun move(step: String, by: Int) = change { QueueRules.moved(it, step, by).takeIf { moved -> moved != it } }

    fun remove(step: String) = change { steps -> steps.filter { it.id != step }.takeIf { it.size < steps.size } }

    /** Applies [edit] to the newest queue and saves all of it. Null means it no longer applies. */
    private fun change(done: () -> Unit = {}, edit: (List<BuildStep>) -> List<BuildStep>?) {
        val now = current() ?: return
        val rules = rules(now) ?: return
        if (busy || !rules.canEdit || !rules.writes) return
        val steps = edit(rules.queue.steps)?.let(QueueRules::inputs) ?: return
        send(now, { server.saveQueue(id, steps.map { if (it.id == "") it.copy(id = null) else it }) }, done)
    }

    fun approve() {
        val now = current() ?: return
        if (!busy && rules(now)?.canApprove == true) send(now, { server.approveQueue(id) }) { draft = null }
    }

    private fun send(now: PlanSituation, request: suspend () -> Written<BuildQueue>, done: () -> Unit) {
        busy = true
        notice = null
        problem = null
        scope.launch {
            when (val result = request()) {
                is Written.Done -> {
                    answer = Answer(now.queueNews, result.value)
                    done()
                }
                is Written.Refused,
                Written.Offline -> {
                    notice = (result as? Written.Refused)?.notPassedOn ?: words(R.string.android_queue_not_saved)
                    refresh()
                }
                Written.Lost -> {
                    notice = words(R.string.android_plan_unconfirmed)
                    refresh()
                }
            }
            busy = false
        }
    }

    /** Tells the agent to begin with an approved queue it never started. */
    fun start(text: String) {
        val now = current() ?: return
        val rules = rules(now) ?: return
        if (!canStart(now, rules)) return
        busy = true
        notice = null
        problem = null
        scope.launch {
            problem = steer(text)
            busy = false
            if (problem == null) {
                started = rules.queue
                notice = words(R.string.buildqueue_action_sent)
            }
        }
    }
}
