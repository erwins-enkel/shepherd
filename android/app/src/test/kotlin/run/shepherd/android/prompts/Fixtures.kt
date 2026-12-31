package run.shepherd.android.prompts

import run.shepherd.android.api.models.AskOption
import run.shepherd.android.api.models.AskQuestion
import run.shepherd.android.api.models.PendingAsk

fun question(
    text: String,
    vararg options: String,
    multi: Boolean = false,
    id: String? = null,
    kind: AskQuestion.Kind? = null,
    allowOther: Boolean? = null,
) = AskQuestion(text, "", multi, options.map { AskOption(it, "") }, id, kind, allowOther)

/** A Claude request: one single choice, one multiple choice, one single choice. */
fun ask(id: String = "tu1") =
    PendingAsk(
        id,
        listOf(
            question("Pick one", "Fast", "Safe"),
            question("Pick any", "A", "B", "C", multi = true),
            question("Name it", "Foo", "Bar"),
        ),
    )

/** A Codex request, with stable ids and kinds of its own. */
fun codexAsk(id: String = "call_1") =
    PendingAsk(
        id,
        listOf(
            question("Which mode?", "Fast", "Safe", id = "mode", kind = AskQuestion.Kind.single, allowOther = false),
            question("Which parts?", "API", "UI", multi = true, id = "parts", kind = AskQuestion.Kind.multi, allowOther = true),
            question("Why?", id = "why", kind = AskQuestion.Kind.freeform),
        ),
    )

fun QuestionForm.question(id: String) = questions.single { it.id == id }
