package run.shepherd.android.prompts

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import run.shepherd.android.api.models.BlockPrompt
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.BlockReason.Shape
import run.shepherd.android.api.models.BlockReasonOptionsInner
import run.shepherd.android.api.models.PendingPlan

class PromptCardTest {
    private val yes = BlockReasonOptionsInner("Yes", "1")
    private val no = BlockReasonOptionsInner("No", "2")
    private val tail = listOf(" Do you want to proceed?", " ❯ 1. Yes", "   2. No", " Esc to cancel")
    private val prompt = BlockPrompt("p1", listOf(" Bash command", "   ls", " Do you want to proceed?"), false, true)
    private val menu = BlockReason(Shape.menu, listOf(yes, no), tail, prompt = prompt)
    private val yesNo = BlockReason(Shape.yesMinusNo, listOf(yes, no), listOf("Continue? (y/n)"), prompt = prompt)

    private fun card(block: BlockReason) = assertNotNull(PromptCard.of(block))

    /** options, browser link, update hint, reply field locked */
    private fun PromptCard.shown() = listOf(options, needsBrowser, serverOutdated, takesKeys)

    @Test
    fun `an open prompt offers its options and locks the reply field`() {
        assertEquals("Bash command\n  ls\nDo you want to proceed?", card(menu).text)
        assertEquals(listOf(listOf("Yes", "No"), false, false, true), card(menu).shown())
        assertEquals(listOf(listOf("Yes", "No"), false, false, true), card(yesNo).shown())
    }

    @Test
    fun `a prompt the server can't answer leads to the browser`() {
        val closed = prompt.copy(answerable = false)
        assertEquals(listOf(emptyList<String>(), true, false, true), card(menu.copy(prompt = closed)).shown())
        val empty = card(menu.copy(options = emptyList(), prompt = closed))
        assertEquals(listOf(emptyList<String>(), true, false, true), empty.shown())
    }

    @Test
    fun `a yes or no line that may be answered already keeps its text and the reply field`() {
        val line = "Continue? (y/n) › yes"
        val card = card(yesNo.copy(tail = listOf(line), prompt = prompt.copy(text = listOf(line), answerable = false)))
        assertEquals(line, card.text)
        assertEquals(listOf(emptyList<String>(), true, false, false), card.shown())
    }

    @Test
    fun `an older server's prompt shows its question and asks for an update`() {
        val card = card(menu.copy(prompt = null))
        assertEquals("Do you want to proceed?", card.text)
        assertEquals(listOf(emptyList<String>(), true, true, true), card.shown())
        // An update wouldn't help here: there is nothing to pick.
        assertEquals(false, card(menu.copy(options = emptyList(), prompt = null)).serverOutdated)
        assertEquals("Which rule?", card(menu.copy(context = listOf("Which rule?"), prompt = null)).text)
        val long = List(9) { "line $it" }
        assertEquals(long.takeLast(6).joinToString("\n"), card(yesNo.copy(tail = long, prompt = null)).text)
    }

    @Test
    fun `a prompt cut off at the top also leads to the browser, and a plan comes along`() {
        val card = card(menu.copy(prompt = prompt.copy(partial = true), plan = PendingPlan("t", "# Plan", true)))
        assertEquals(listOf(listOf("Yes", "No"), true, false, true), card.shown())
        assertEquals("# Plan", card.plan?.plan)
    }

    @Test
    fun `questions and other blocks are no prompt`() {
        assertNull(PromptCard.of(null))
        assertNull(PromptCard.of(menu.copy(ask = ask())))
        for (shape in listOf(Shape.awaitingMinusInput, Shape.stall, Shape.quota, Shape.unknown_default_open_api))
            assertNull(PromptCard.of(menu.copy(shape = shape)))
    }
}
