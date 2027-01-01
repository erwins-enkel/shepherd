package run.shepherd.android.task

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ShapeBriefRequest
import run.shepherd.android.api.models.ShapeRequest
import run.shepherd.android.api.models.ShapeRound
import run.shepherd.android.prompts.QuestionForm
import run.shepherd.android.server.ShapeException
import run.shepherd.android.server.ShapeProblem
import run.shepherd.android.server.ShapeServer

/** Why a task can't be shaped now, the most pressing first. */
enum class ShapeBlocker {
    Running,
    WrongMode,
    NoRepo,
    EmptyPrompt;

    companion object {
        fun of(running: Boolean, mode: TaskMode, repo: String?, prompt: String): ShapeBlocker? =
            when {
                running -> Running
                !mode.shaped -> WrongMode
                repo.isNullOrBlank() -> NoRepo
                prompt.isBlank() -> EmptyPrompt
                else -> null
            }
    }
}

/** What a round is about. When it changes, the round is out of date. */
data class ShapeSubject(val repo: String, val prompt: String, val provider: AgentProvider, val model: String?, val mode: TaskMode)

/** One round of questions about a prompt (`ShapeRoundModel.swift`). It never changes the prompt itself. */
class Shaping(private val server: ShapeServer, private val scope: CoroutineScope, private val now: () -> Long) {
    /** An unfinished, answered or failed round. Null when there is none. */
    var subject by mutableStateOf<ShapeSubject?>(null)
        private set

    var since by mutableStateOf(0L)
        private set

    var running by mutableStateOf(false)
        private set

    /** The brief is being written from the answers. */
    var composing by mutableStateOf(false)
        private set

    var round by mutableStateOf<ShapeRound?>(null)
        private set

    /** The questions of [round]. */
    var form by mutableStateOf<QuestionForm?>(null)
        private set

    var problem by mutableStateOf<ShapeProblem?>(null)
        private set

    private var job: Job? = null

    val visible: Boolean
        get() = subject != null

    val canUseBrief: Boolean
        get() = !composing && form?.complete == true

    fun start(subject: ShapeSubject) {
        if (running || composing) return
        discard()
        this.subject = subject
        running = true
        since = now()
        job =
            scope.launch {
                try {
                    val model = subject.model?.takeIf { it != "default" }
                    val answer = server.shape(ShapeRequest(subject.repo, subject.prompt, subject.provider, model))
                    form = QuestionForm.of(answer.block.id, answer.block.questions)
                    round = answer
                } catch (e: ShapeException) {
                    problem = e.problem
                }
                running = false
            }
    }

    /** Has the brief written. A failure leaves the round and its answers as they are. */
    fun useBrief(onBrief: (String) -> Unit) {
        val round = round ?: return
        val answers = form?.takeIf { canUseBrief }?.answers() ?: return
        composing = true
        problem = null
        job =
            scope.launch {
                val brief =
                    try {
                        server.brief(ShapeBriefRequest(round.draft, round.block, answers))
                    } catch (e: ShapeException) {
                        problem = e.problem
                        null
                    }
                composing = false
                if (brief != null) {
                    // It is the end of the round, and of this coroutine with it.
                    discard()
                    onBrief(brief)
                }
            }
    }

    fun discard() {
        job?.cancel()
        job = null
        subject = null
        running = false
        composing = false
        round = null
        form = null
        problem = null
    }
}
