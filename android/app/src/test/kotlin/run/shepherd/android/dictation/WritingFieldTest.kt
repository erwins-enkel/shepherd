package run.shepherd.android.dictation

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import kotlin.test.Test
import kotlin.test.assertEquals

class WritingFieldTest {
    private fun insert(before: String, words: String, after: String = "") =
        TextFieldValue(before + after, TextRange(before.length)).insert(words).let { it.text.replaceRange(it.selection.min, it.selection.max, "|") }

    @Test
    fun `words don't touch`() {
        assertEquals("word|", insert("", " word "))
        assertEquals("Existing\nword|", insert("Existing\n", " word "))
        assertEquals("one two| three", insert("one", "two", "three"))
        assertEquals("one two|, three", insert("one", "two", ", three"))
        assertEquals("one two| three", insert("one ", "two", " three"))
        assertEquals("one|three", insert("one", "  ", "three"))
    }

    @Test
    fun `the cursor stays with the text it was put in`() {
        var text = "draft"
        val field = WritingField({ text }) { text = it }
        assertEquals(TextRange(5), field.value.selection)
        field.edit(TextFieldValue("draft", TextRange(2)))
        assertEquals(TextRange(2), field.value.selection)
        text = "from elsewhere"
        assertEquals(TextFieldValue(text, TextRange(14)), field.value)
    }

    @Test
    fun `an edit the draft refuses isn't shown`() {
        val field = WritingField({ "fixed" }) {}
        field.edit(TextFieldValue("changed", TextRange(1)))
        assertEquals("fixed", field.value.text)
    }
}
