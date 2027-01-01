package run.shepherd.android.dictation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue

/** A draft with its cursor. The text belongs to [read] and [write]; the cursor is kept here. */
class WritingField(private val read: () -> String, private val write: (String) -> Unit) {
    private var last by mutableStateOf(endingIn(read()))

    /** The cursor is at the end of a text that came from elsewhere. */
    val value: TextFieldValue
        get() = read().let { if (last.text == it) last else endingIn(it) }

    fun edit(next: TextFieldValue) {
        last = next
        if (next.text != read()) write(next.text)
    }

    private fun endingIn(text: String) = TextFieldValue(text, TextRange(text.length))
}

/** Puts [spoken] in place of the selection, with spaces where words would touch. */
fun TextFieldValue.insert(spoken: String): TextFieldValue {
    val words = spoken.trim()
    if (words.isEmpty()) return this
    val before = text.substring(0, selection.min)
    val after = text.substring(selection.max)
    val written = before + (if (before.isEmpty() || before.last().isWhitespace()) "" else " ") + words
    val gap = if (after.firstOrNull()?.isLetterOrDigit() == true) " " else ""
    return TextFieldValue(written + gap + after, TextRange(written.length))
}
