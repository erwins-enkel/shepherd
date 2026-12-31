package run.shepherd.android.gradle

import groovy.json.JsonOutput
import groovy.json.JsonSlurper
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class MessageCatalogTest {
    private fun catalog(vararg entries: Pair<String, Any?>) = mapOf(*entries)

    /** The text of the only string in the rendered German file. */
    private fun german(en: String, de: String): String =
        MessageCatalog.render(catalog("a" to de), catalog("a" to en))
            .substringAfter("<string name=\"a\"")
            .substringBefore("</string>")

    @Test
    fun `the cases shared with the Bun check`() {
        @Suppress("UNCHECKED_CAST")
        val cases =
            (JsonSlurper().parse(File("src/test/resources/catalog-cases.json")) as Map<String, List<Map<String, Any>>>)
                .getValue("rules")
        assertTrue(cases.isNotEmpty())
        for (case in cases) {
            fun problems(which: String): List<String> {
                val pair = case.getValue(which) as Map<*, *>
                val (en, de) = listOf("en", "de").map { MessageCatalog.parse(JsonOutput.toJson(pair[it])) }
                return MessageCatalog.problems(en, de)
            }
            assertEquals(emptyList(), problems("accepted"), "${case["rule"]}: accepted")
            assertTrue(problems("rejected").isNotEmpty(), "${case["rule"]}: rejected")
        }
    }

    @Test
    fun `German keeps the English numbers when it reorders placeholders`() {
        assertEquals(">\"Von %2\$s sind %1\$s da\"", german("{count} of {total}", "Von {total} sind {count} da"))
    }

    @Test
    fun `a percent sign is escaped only beside placeholders`() {
        assertEquals(">\"%1\$s %%\"", german("{n} %", "{n} %"))
        assertEquals(" formatted=\"false\">\"50 % da\"", german("50 % left", "50 % da"))
    }

    @Test
    fun `glossary markers become their label`() {
        assertEquals(" formatted=\"false\">\"Ein Epic hier\"", german("[[epic|epic]]", "Ein [[epic|Epic]] hier"))
    }

    @Test
    fun `quotes, newlines, markup and edge spaces survive`() {
        assertEquals(
            " formatted=\"false\">\" @a \\\"b\\\" it\\'s\\n&lt;c&gt; &amp; \\\\d \"",
            german("x", " @a \"b\" it's\n<c> & \\d "),
        )
    }
}
