package run.shepherd.android.commands

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

/** The fuzzy cases of `IOSCommandBarTests.swift`. */
class FuzzyTest {
    private fun match(query: String, text: String) = assertNotNull(Fuzzy.score(query, text))

    @Test
    fun `tiers and scores are those of the web`() {
        assertEquals(Fuzzy.Match(4029, listOf(0, 1, 2, 3), Fuzzy.Kind.Exact, 4), match("shep", "Shep"))
        assertEquals(Fuzzy.Match(3029, listOf(0, 1, 2, 3), Fuzzy.Kind.Prefix, 4), match("shep", "Shepherd"))
        assertEquals(Fuzzy.Match(2029, listOf(3, 4, 5, 6), Fuzzy.Kind.Substring, 4), match("shep", "my Shepherd"))
        assertEquals(Fuzzy.Match(1017, listOf(0, 1, 3), Fuzzy.Kind.Fuzzy, 4), match("shp", "Shepherd"))
        assertEquals(Fuzzy.Match(0, emptyList(), Fuzzy.Kind.Empty, 0), match("", "anything"))
        assertNull(Fuzzy.score("missing", "Shepherd"))
    }

    @Test
    fun `a match is not spread too far, and its quality is limited`() {
        assertNotNull(Fuzzy.score("ab", "a1234b"))
        assertNull(Fuzzy.score("ab", "a12345b"))
        assertNotNull(Fuzzy.score("a", "very long text a"))
        assertEquals(4250, match("a".repeat(100), "a".repeat(100)).score)
        // The first fit counts, even when a later one is better.
        assertNull(Fuzzy.score("ab", "a123456789ab"))
    }

    @Test
    fun `positions count what a reader sees as one character`() {
        assertEquals(listOf(2, 3), match("är", "🦊 Ärger").positions)
        assertEquals(listOf(0, 1, 2), match("grö", "Größe").positions)
        assertEquals(listOf(2), match("c", "İ cat").positions)
        assertEquals(listOf(0), match("ä", "A\u0308pfel").positions)
        assertEquals(listOf("👩‍🚀", " ", "Ä"), Fuzzy.characters("👩‍🚀 A\u0308"))
        assertEquals(emptyList(), Fuzzy.characters(""))
    }
}
