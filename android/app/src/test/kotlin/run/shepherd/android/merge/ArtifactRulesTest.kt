package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.SessionArtifact
import run.shepherd.android.herd.words

/** The cases of `ArtifactRowRulesTests.swift`. */
class ArtifactRulesTest {
    private fun artifact(
        title: String,
        updated: Long = 1,
        hidden: Long? = null,
        url: String = "https://claude.ai/artifact/$title",
    ) = SessionArtifact(url, title, 2, 1, updated, null, hiddenAt = hidden)

    private fun shown(vararg artifacts: SessionArtifact) = ArtifactRules.shown(artifacts.toList()).map { it.title }

    @Test
    fun `the newest comes first, and of two equally new ones the later`() {
        assertEquals(emptyList(), ArtifactRules.shown(null))
        assertEquals(listOf("new", "old"), shown(artifact("new", 5), artifact("old", 1)))
        assertEquals(listOf("new", "x"), shown(artifact("x", 5), artifact("new", 5)))
        val bad = artifact("bad", 9, url = "https://evil.example/artifact/x")
        assertEquals(listOf("b", "c", "a"), shown(artifact("a", 1), artifact("b", 3), bad, artifact("c", 2)))
    }

    @Test
    fun `hidden ones are gone until a new one is published`() {
        val hidden = arrayOf(artifact("a", 1, hidden = 5), artifact("b", 3, hidden = 5))
        assertEquals(emptyList(), shown(*hidden))
        assertEquals(listOf("new", "b", "a"), shown(*hidden, artifact("new", 7)))
    }

    @Test
    fun `only links to published artifacts are opened`() {
        assertTrue(ArtifactRules.opens(artifact("GEQx5QVP82WzdTBfcxx313")))
        assertTrue(ArtifactRules.opens(artifact("a", url = "https://claude.ai/code/artifact/a_b-1")))
        for (bad in
            listOf(
                "http://claude.ai/artifact/a",
                "https://claude.ai/artifact/a?x=1",
                "https://claude.ai/artifact/a/",
                "https://evil.example/artifact/a",
                "https://claude.ai.evil.example/artifact/a",
                "https://claude.ai/artifact/a\n",
            ))
            assertFalse(ArtifactRules.opens(artifact("a", url = bad)), bad)
    }

    @Test
    fun `the facts name the count once there are several`() {
        val a = artifact("Canvas")
        assertEquals(words(R.string.artifactrow_menu_facts, 2, "now"), ArtifactRules.cardFacts(a, 1, "now"))
        assertEquals(words(R.string.native_ios_artifact_newest_facts, 4, "now"), ArtifactRules.cardFacts(a, 4, "now"))
    }
}
