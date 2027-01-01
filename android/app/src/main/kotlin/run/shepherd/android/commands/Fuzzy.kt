package run.shepherd.android.commands

import java.text.BreakIterator
import java.text.Normalizer
import java.util.Locale

/** How well a query fits a text (`IOSFuzzy.swift`, the web's `fuzzy.ts`). */
object Fuzzy {
    enum class Kind(val base: Int) { Empty(0), Exact(4000), Prefix(3000), Substring(2000), Fuzzy(1000) }

    /** [positions] are indices into [characters] of the text. */
    data class Match(val score: Int, val positions: List<Int>, val kind: Kind, val span: Int)

    /** What a reader sees as one character each, such as "ä" or an emoji, however it is encoded. */
    fun characters(text: String): List<String> {
        val whole = Normalizer.normalize(text, Normalizer.Form.NFC)
        val breaks = BreakIterator.getCharacterInstance(Locale.ROOT).apply { setText(whole) }
        breaks.first()
        return generateSequence(0) { breaks.next().takeIf { it != BreakIterator.DONE } }.zipWithNext(whole::substring).toList()
    }

    /** Takes the first place where each character fits, even when a later one would fit better. Null is no match. */
    fun score(query: String, text: String): Match? {
        if (query.isEmpty()) return Match(0, emptyList(), Kind.Empty, 0)
        val wanted = characters(query.lowercase(Locale.ROOT))
        val all = characters(text)
        val positions = mutableListOf<Int>()
        var quality = 0
        for ((index, character) in all.withIndex()) {
            if (positions.size == wanted.size) break
            if (character.lowercase(Locale.ROOT) != wanted[positions.size]) continue
            quality += 1
            if (index == 0 || separates(all[index - 1])) quality += 10
            if (positions.lastOrNull() == index - 1) quality += 5
            positions += index
        }
        if (positions.size < wanted.size) return null
        val span = positions.last() - positions.first() + 1
        val kind =
            when {
                span != wanted.size -> Kind.Fuzzy
                positions.first() != 0 -> Kind.Substring
                span == all.size -> Kind.Exact
                else -> Kind.Prefix
            }
        if (kind == Kind.Fuzzy && span > maxOf(wanted.size * 3, wanted.size + 2)) return null
        return Match(kind.base + (quality - (span - wanted.size)).coerceIn(-250, 250), positions, kind, span)
    }

    private fun separates(character: String) = character in "-_/." || character.all { it.isWhitespace() || it == '\uFEFF' }
}
