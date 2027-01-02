package run.shepherd.android.prompts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import run.shepherd.android.api.models.AskQuestion
import run.shepherd.android.api.models.BlockPrompt
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.BlockReason.Shape
import run.shepherd.android.api.models.BlockReasonOptionsInner
import run.shepherd.android.api.models.PendingAsk
import run.shepherd.android.api.models.PendingPlan

class InPlaceAnswerTest {
    private val one = PendingAsk("tu1", listOf(question("Which mode?", "Fast", "Safe")))

    private fun asking(vararg asks: PendingAsk) = BlockReason(Shape.menu, emptyList(), emptyList(), asks = asks.toList())

    private fun of(block: BlockReason?, open: (List<PendingAsk>) -> List<PendingAsk> = { it }) = InPlaceAnswer.of(block, open)

    @Test
    fun `one question with one answer is answered by a tap`() {
        val choice = assertIs<InPlaceAnswer.Choice>(of(asking(one)))
        assertEquals("Which mode?", choice.question)
        assertEquals(listOf("Fast", "Safe"), choice.options.map { it.label })
        assertEquals(true, choice.other)
        val strict = PendingAsk("tu1", listOf(question("Which?", "A", "B", allowOther = false, id = "x", kind = AskQuestion.Kind.single)))
        assertEquals(false, assertIs<InPlaceAnswer.Choice>(of(asking(strict))).other)
    }

    @Test
    fun `anything more opens the sheet`() {
        val multi = PendingAsk("tu1", listOf(question("Pick any", "A", "B", multi = true)))
        val free = PendingAsk("tu1", listOf(question("Why?", id = "why", kind = AskQuestion.Kind.freeform)))
        for (ask in listOf(ask(), multi, free)) assertEquals(InPlaceAnswer.Sheet(ask, ask.questions.first().question), of(asking(ask)))
        assertEquals("tu1", assertIs<InPlaceAnswer.Sheet>(of(asking(one, one.copy(toolUseId = "tu2")))).ask.toolUseId)
    }

    @Test
    fun `an answered question offers nothing any more`() {
        assertNull(of(asking(one)) { emptyList() })
        assertEquals("tu2", assertIs<InPlaceAnswer.Sheet>(of(asking(one, one.copy(toolUseId = "tu2"))) { it.drop(1) }).ask.toolUseId)
    }

    @Test
    fun `a prompt is answered here only if all of it is known and it is no plan`() {
        val prompt = BlockPrompt("p1", listOf("Proceed?"), false, true)
        val menu = BlockReason(Shape.menu, listOf(BlockReasonOptionsInner("Yes", "1"), BlockReasonOptionsInner("No", "2")), emptyList(), prompt = prompt)
        assertEquals(listOf("Yes", "No"), assertIs<InPlaceAnswer.Prompt>(of(menu)).card.options)
        assertNull(of(menu.copy(prompt = prompt.copy(partial = true))))
        assertNull(of(menu.copy(prompt = prompt.copy(answerable = false))))
        assertNull(of(menu.copy(prompt = null)))
        assertNull(of(menu.copy(plan = PendingPlan("p", "do it", false))))
        assertNull(of(null))
    }
}
