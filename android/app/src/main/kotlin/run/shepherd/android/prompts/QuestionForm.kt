package run.shepherd.android.prompts

import androidx.compose.runtime.mutableStateMapOf
import run.shepherd.android.R
import run.shepherd.android.api.models.AskOption
import run.shepherd.android.api.models.AskQuestion
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.PlanQuestion
import run.shepherd.android.api.models.QuestionKind
import run.shepherd.android.api.models.RawAnswer

/** Every open question request of a block, or the single one an older server sends. */
fun BlockReason?.requests(): List<PendingAsk> = this?.asks ?: listOfNotNull(this?.ask)

/** The agent waits at a question or prompt, which the Enter of a message would answer. */
fun BlockReason?.takesEnter(): Boolean = requests().isNotEmpty() || PromptCard.of(this)?.takesKeys == true

/** Why nothing may be typed for the operator; null when it may. [known]: it was read whether the agent waits. */
fun steerLock(prompting: Boolean, known: Boolean): Int? =
    when {
        prompting -> R.string.android_plan_steer_waiting
        !known -> R.string.android_steer_prompt_unknown
        else -> null
    }

/**
 * The operator's answers to one request (`AskForm` and `QuestionFormModel.swift`): Claude's
 * AskUserQuestion, a Codex question or a form in a plan. Snapshot state, so a text field doesn't lose
 * characters.
 */
class QuestionForm
private constructor(
    /** What the answers name: the question request, or the plan's block. */
    private val request: String,
    val questions: List<Question>,
    /** Choosing nothing in a multiple choice is the answer "none". The server refuses that elsewhere. */
    val emptyMulti: Boolean,
) {
    constructor(ask: PendingAsk) : this(ask.toolUseId, ask.questions.mapIndexed(::question), emptyMulti = false)

    enum class Kind {
        Single,
        Multi,
        Freeform,
        /** From a newer server. The form never makes up an answer for it. */
        Unknown,
    }

    data class Question(
        /** What the server resolves the answer against: a stable id, or the index on older servers. */
        val id: String,
        val header: String,
        val prompt: String,
        val kind: Kind,
        val options: List<AskOption>,
        val allowsOther: Boolean,
    )

    private val chosen = mutableStateMapOf<String, Set<Int>>()
    private val other = mutableStateMapOf<String, Boolean>()
    private val texts = mutableStateMapOf<String, String>()

    fun isChosen(question: Question, option: Int): Boolean = option in chosen[question.id].orEmpty()

    fun isOther(question: Question): Boolean = question.allowsOther && other[question.id] == true

    /** The free answer: all of a freeform question, or what "Other…" means. */
    fun text(question: Question): String = texts[question.id].orEmpty()

    /** Picks an option of a single choice, or switches one of a multiple choice. */
    fun choose(question: Question, option: Int) {
        val before = chosen[question.id].orEmpty()
        if (question.kind == Kind.Single) {
            chosen[question.id] = setOf(option)
            other[question.id] = false
        } else chosen[question.id] = if (option in before) before - option else before + option
    }

    fun chooseOther(question: Question) {
        if (question.kind == Kind.Single) {
            chosen[question.id] = emptySet()
            other[question.id] = true
        } else other[question.id] = !isOther(question)
    }

    fun write(question: Question, text: String) {
        texts[question.id] = if (question.kind == Kind.Freeform) text else text.take(OTHER_LENGTH)
    }

    /** Every question has an answer the server accepts. */
    val complete: Boolean
        get() = questions.all { question ->
            when (question.kind) {
                Kind.Freeform -> text(question).isNotBlank()
                Kind.Unknown -> false
                Kind.Multi if emptyMulti -> true
                else ->
                    if (isOther(question)) text(question).isNotBlank() else chosen[question.id].orEmpty().isNotEmpty()
            }
        }

    fun answers(): List<RawAnswer> = questions.map { question ->
        if (question.kind == Kind.Freeform || question.kind == Kind.Unknown)
            RawAnswer(request, question.id, text = text(question))
        else
            RawAnswer(
                request,
                question.id,
                chosen[question.id].orEmpty().sorted().map(Int::toLong),
                text(question).trim().takeIf { isOther(question) },
            )
    }

    companion object {
        private const val OTHER_LENGTH = 500

        /** The form [block] of a plan. */
        fun of(block: String, questions: List<PlanQuestion>) =
            QuestionForm(
                block,
                questions.map {
                    val kind =
                        when (it.kind) {
                            QuestionKind.single -> Kind.Single
                            QuestionKind.multi -> Kind.Multi
                            QuestionKind.freeform -> Kind.Freeform
                            QuestionKind.unknown_default_open_api -> Kind.Unknown
                        }
                    val options = it.options.orEmpty().map { label -> AskOption(label, "") }
                    Question(it.id, "", it.prompt, kind, options, allowsOther = false)
                },
                emptyMulti = true,
            )

        private fun question(index: Int, question: AskQuestion): Question {
            val kind = kind(question)
            return Question(
                question.id ?: index.toString(),
                question.header,
                question.question,
                kind,
                question.options,
                allowsOther = (kind == Kind.Single || kind == Kind.Multi) && question.allowOther != false,
            )
        }

        private fun kind(question: AskQuestion): Kind =
            when (question.kind) {
                AskQuestion.Kind.single -> Kind.Single
                AskQuestion.Kind.multi -> Kind.Multi
                AskQuestion.Kind.freeform -> Kind.Freeform
                AskQuestion.Kind.unknown_default_open_api -> Kind.Unknown
                null -> if (question.multiSelect) Kind.Multi else Kind.Single
            }
    }
}
