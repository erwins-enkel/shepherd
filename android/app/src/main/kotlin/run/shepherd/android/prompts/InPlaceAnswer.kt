package run.shepherd.android.prompts

import run.shepherd.android.api.models.AskOption
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.PendingAsk

/** How what a session asks can be answered from the session list. */
sealed interface InPlaceAnswer {
    /** One question with one answer out of [options]. [other]: or one in the operator's own words, in the sheet. */
    data class Choice(val ask: PendingAsk, val question: String, val options: List<AskOption>, val other: Boolean) : InPlaceAnswer

    /** A menu or (y/n) prompt of the terminal. */
    data class Prompt(val card: PromptCard) : InPlaceAnswer

    /** More than a tap can answer: the sheet of [ask] does, and then that of the next one. */
    data class Sheet(val ask: PendingAsk, val question: String) : InPlaceAnswer

    companion object {
        /** Null when only the session's own screen can answer, or nothing is asked. [open]: of [AskAnswerFlow.open]. */
        fun of(block: BlockReason?, open: (List<PendingAsk>) -> List<PendingAsk>): InPlaceAnswer? {
            val all = block.requests()
            if (all.isNotEmpty()) {
                val ask = open(all).firstOrNull() ?: return null
                val questions = QuestionForm(ask).questions
                val only = questions.singleOrNull()
                return if (all.size == 1 && only?.kind == QuestionForm.Kind.Single && only.options.isNotEmpty())
                    Choice(ask, only.prompt, only.options, only.allowsOther)
                else Sheet(ask, questions.firstOrNull()?.prompt.orEmpty())
            }
            val card = PromptCard.of(block) ?: return null
            return Prompt(card).takeIf { card.prompt != null && !card.needsBrowser && card.plan == null }
        }
    }
}
