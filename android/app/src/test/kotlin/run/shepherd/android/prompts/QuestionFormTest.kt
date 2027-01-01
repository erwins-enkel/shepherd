package run.shepherd.android.prompts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.api.models.AskQuestion
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.RawAnswer
import run.shepherd.android.prompts.QuestionForm.Kind

/** The form cases of `QuestionFormCoreTests.swift` and the mapping cases of `AskAnswerFlowTests.swift`. */
class QuestionFormTest {
    @Test
    fun `an ask is keyed by its index and its kind follows multiSelect`() {
        val questions = QuestionForm(ask()).questions
        assertEquals(listOf("0", "1", "2"), questions.map { it.id })
        assertEquals(listOf(Kind.Single, Kind.Multi, Kind.Single), questions.map { it.kind })
        assertEquals(listOf("Fast", "Safe"), questions[0].options.map { it.label })
        assertTrue(questions.all { it.allowsOther })
    }

    @Test
    fun `a Codex question keeps its id and kind, and says itself whether it takes another answer`() {
        val questions = QuestionForm(codexAsk()).questions
        assertEquals(listOf("mode", "parts", "why"), questions.map { it.id })
        assertEquals(listOf(Kind.Single, Kind.Multi, Kind.Freeform), questions.map { it.kind })
        assertEquals(listOf("parts"), questions.filter { it.allowsOther }.map { it.id })
    }

    @Test
    fun `every request is read, and an older server's single one`() {
        assertEquals(emptyList(), (null as BlockReason?).requests())
        val block = BlockReason(BlockReason.Shape.menu, emptyList(), emptyList())
        assertEquals(emptyList(), block.requests())
        assertEquals(listOf(ask()), block.copy(ask = ask()).requests())
        assertEquals(listOf(ask(), codexAsk()), block.copy(ask = ask(), asks = listOf(ask(), codexAsk())).requests())
    }

    @Test
    fun `every question needs an answer, and spaces are none`() {
        val form = QuestionForm(codexAsk())
        assertFalse(form.complete)
        form.choose(form.question("mode"), 0)
        form.choose(form.question("parts"), 1)
        assertFalse(form.complete)
        form.write(form.question("why"), " \n\t ")
        assertFalse(form.complete)
        form.write(form.question("why"), "because")
        assertTrue(form.complete)
        // The server rejects an empty multiple choice.
        form.choose(form.question("parts"), 1)
        assertFalse(form.complete)
    }

    @Test
    fun `another answer needs its text`() {
        val form = QuestionForm(PendingAsk("t", listOf(question("One", "A", "B"), question("Many", "A", "B", "C", multi = true))))
        val (one, many) = form.questions
        form.chooseOther(one)
        form.choose(many, 0)
        assertFalse(form.complete)
        form.write(one, "  mine  ")
        assertTrue(form.complete)
        form.chooseOther(many)
        assertFalse(form.complete)
        form.write(many, "also")
        form.choose(many, 2)
        assertEquals(
            listOf(RawAnswer("t", "0", emptyList(), "mine"), RawAnswer("t", "1", listOf(0, 2), "also")),
            form.answers(),
        )
        // Switched off again, its text stays in the field but isn't sent.
        form.chooseOther(many)
        assertEquals(RawAnswer("t", "1", listOf(0, 2)), form.answers()[1])
        form.choose(one, 1)
        assertEquals(RawAnswer("t", "0", listOf(1)), form.answers()[0])
    }

    @Test
    fun `a question without another answer ignores one`() {
        val form = QuestionForm(codexAsk())
        val mode = form.question("mode")
        form.write(mode, "x")
        form.chooseOther(mode)
        assertFalse(form.isOther(mode))
        form.choose(mode, 0)
        assertEquals(RawAnswer("call_1", "mode", listOf(0)), form.answers()[0])
    }

    @Test
    fun `answers carry sorted options and freeform text as it was typed`() {
        val form = QuestionForm(ask())
        for (option in listOf(2, 0, 1)) form.choose(form.question("1"), option)
        assertEquals(RawAnswer("tu1", "1", listOf(0, 1, 2)), form.answers()[1])
        val codex = QuestionForm(codexAsk())
        codex.write(codex.question("why"), "  Keep this spacing.\n")
        assertEquals(RawAnswer("call_1", "why", text = "  Keep this spacing.\n"), codex.answers()[2])
    }

    @Test
    fun `a kind of question this app doesn't know can't be answered`() {
        val unknown = question("Rank", "A", kind = AskQuestion.Kind.unknown_default_open_api)
        val form = QuestionForm(PendingAsk("t", listOf(unknown)))
        form.choose(form.questions[0], 0)
        form.write(form.questions[0], "x")
        assertFalse(form.complete)
    }
}
