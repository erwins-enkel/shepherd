package run.shepherd.android.prompts

import androidx.compose.runtime.mutableStateMapOf
import run.shepherd.android.api.models.AskOption
import run.shepherd.android.api.models.AskQuestion
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.RawAnswer

/** Every open question request of a block, or the single one an older server sends. */
fun BlockReason?.requests(): List<PendingAsk> = this?.asks ?: listOfNotNull(this?.ask)

/**
 * The operator's answers to one request (`AskForm` and `QuestionFormModel.swift`): Claude's
 * AskUserQuestion or a Codex question. Snapshot state, so a text field doesn't lose characters.
 */
class QuestionForm(val ask: PendingAsk) {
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

    val questions = ask.questions.mapIndexed { index, question ->
        val kind = kind(question)
        Question(
            question.id ?: index.toString(),
            question.header,
            question.question,
            kind,
            question.options,
            allowsOther = (kind == Kind.Single || kind == Kind.Multi) && question.allowOther != false,
        )
    }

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
                else ->
                    if (isOther(question)) text(question).isNotBlank() else chosen[question.id].orEmpty().isNotEmpty()
            }
        }

    fun answers(): List<RawAnswer> = questions.map { question ->
        if (question.kind == Kind.Freeform || question.kind == Kind.Unknown)
            RawAnswer(ask.toolUseId, question.id, text = text(question))
        else
            RawAnswer(
                ask.toolUseId,
                question.id,
                chosen[question.id].orEmpty().sorted().map(Int::toLong),
                text(question).trim().takeIf { isOther(question) },
            )
    }

    private companion object {
        const val OTHER_LENGTH = 500

        fun kind(question: AskQuestion): Kind =
            when (question.kind) {
                AskQuestion.Kind.single -> Kind.Single
                AskQuestion.Kind.multi -> Kind.Multi
                AskQuestion.Kind.freeform -> Kind.Freeform
                AskQuestion.Kind.unknown_default_open_api -> Kind.Unknown
                null -> if (question.multiSelect) Kind.Multi else Kind.Single
            }
    }
}
