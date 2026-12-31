package run.shepherd.android.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertTrue
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.session

/** The cases of `SessionDesigLinksTests.swift` and the Markdown ones of `IOSChatTests.swift`. */
class ChatMarkdownTest {
    private val live = mapOf("TASK-31" to "s31")

    private fun prose(source: String, known: Map<String, String> = emptyMap()) =
        ChatMarkdown.blocks(source, known).mapNotNull { (it.content as? ChatBlock.Prose)?.text }

    /** Every span as its text and what it does. */
    private fun spans(source: String, known: Map<String, String> = emptyMap()) =
        prose(source, known).flatMap { text -> text.spans.map { text.text.substring(it.start, it.end) to it.style } }

    private fun sessions(source: String) =
        spans(source, live).mapNotNull { (text, style) -> (style as? TextStyle.Session)?.let { text to it.id } }

    @Test
    fun `blocks keep their structure`() {
        val blocks = ChatMarkdown.blocks("## Ergebnis\n\nAlles **bereit**.\n\n- Erst `swift build`\n- Dann testen\n\n---")
        assertTrue(assertIs<ChatBlock.Prose>(blocks.first().content).heading)
        assertEquals(listOf(null, null, "•", "•", null), blocks.map { it.marker })
        assertEquals(ChatBlock.Rule, blocks.last().content)
        assertEquals(
            listOf("bereit" to TextStyle.Bold, "swift build" to TextStyle.Code),
            spans("Alles **bereit** `swift build`"),
        )
    }

    @Test
    fun `lists count, nest and continue`() {
        val blocks = ChatMarkdown.blocks("3. three\n\n   more\n4. four\n   - inner\n\n> quote")
        assertEquals(listOf("3.", "", "4.", "•", null), blocks.map { it.marker })
        assertEquals(listOf(0, 0, 0, 1, 1), blocks.map { it.depth })
        assertEquals(listOf("•", "•"), ChatMarkdown.blocks("- - a").map { it.marker })
        assertEquals(listOf("•", "•"), ChatMarkdown.blocks("-\n- b").map { it.marker })
    }

    @Test
    fun `code blocks and tables`() {
        assertEquals(ChatBlock.Preformatted("a\n  b"), ChatMarkdown.blocks("```kotlin\na\n  b\n```").single().content)
        val table = assertIs<ChatBlock.Table>(ChatMarkdown.blocks("| A | B |\n|---|---|\n| `x` | 2 |").single().content)
        assertEquals(listOf(listOf("A", "B"), listOf("x", "2")), table.rows.map { row -> row.map { it.text } })
    }

    @Test
    fun `line breaks stay only in prompts`() {
        assertEquals("a b", prose("a\nb").single().text)
        val prompt = ChatMarkdown.blocks("a\nb", breaks = true).single().content
        assertEquals("a\nb", assertIs<ChatBlock.Prose>(prompt).text.text)
    }

    @Test
    fun `only web addresses become links`() {
        val url = "https://example.com/pull/1"
        assertEquals(listOf("the PR" to TextStyle.Web(url), url to TextStyle.Web(url)), spans("[the PR]($url) $url"))
        for (target in listOf("javascript:alert(1)", "intent://x", "file:///etc/passwd", "x-shepherd-session:s31", "/a"))
            assertEquals(emptyList(), spans("[tap]($target)", live), target)
    }

    @Test
    fun `HTML and images are only text`() {
        assertEquals("a <b>c</b> logo", prose("a <b>c</b> ![logo](https://example.com/x.png)").single().text)
        assertEquals("<script>x</script>", prose("<script>x</script>").single().text.trim())
    }

    @Test
    fun `hostile nesting ends`() {
        val deep = 20_000
        for (source in listOf("> ".repeat(deep) + "x", "- ".repeat(deep) + "x", "*a **b ".repeat(deep), "[".repeat(deep)))
            assertTrue(ChatMarkdown.blocks(source).isNotEmpty())
    }

    @Test
    fun `known tasks link in any case and unknown ones stay text`() {
        assertEquals(listOf("TASK-31" to "s31", "task-31" to "s31"), sessions("See TASK-31, task-31 and TASK-99."))
        assertEquals(emptyList(), spans("TASK-31"))
    }

    @Test
    fun `task names respect boundaries, code and links`() {
        assertEquals(emptyList(), sessions("TASK-311 shepherd/task-31 TASK-31x"))
        assertEquals(emptyList(), sessions("`TASK-31`"))
        assertEquals(emptyList(), sessions("```\nTASK-31\n```"))
        val url = "https://example.com"
        assertEquals(listOf("TASK-31" to TextStyle.Web(url)), spans("[TASK-31]($url)", live))
        assertEquals(listOf("TASK-31" to "s31"), sessions("**TASK-31** done"))
        assertEquals(listOf("TASK-31" to "s31"), sessions("- Siehe TASK-31 und TASK-99\n- `TASK-31` bleibt Code"))
    }

    @Test
    fun `the index names only sessions on the chat's own machine`() {
        fun on(id: String, desig: String, machine: String? = null) =
            session(id).copy(desig = desig, host = machine?.let { SessionHost(it, it, InstancePlatform.macos) })
        val all = listOf(on("l7", "TASK-07"), on("m7", "TASK-07", "mac"), on("m8", "task-08", "mac"))
        assertEquals(mapOf("TASK-07" to "l7"), TaskReferences.index(all, on("l1", "TASK-01")))
        assertEquals(mapOf("TASK-07" to "m7", "TASK-08" to "m8"), TaskReferences.index(all, on("m1", "TASK-01", "mac")))
        assertTrue(TaskReferences.index(all, on("p1", "TASK-01", "pi")).isEmpty())
    }
}
