package run.shepherd.android.gradle

import groovy.json.JsonSlurper

/**
 * Turns the web message catalogs (`ui/messages/en.json` and `de.json`) into Android string
 * resources.
 *
 * Placeholders are numbered by first appearance in the English text and German uses the same
 * numbers, so a translator may reorder them freely (the rule of `native/scripts/gen-strings.ts`).
 *
 * The rules in [problems] are the only reasons a catalog is refused. `scripts/check-android-strings.ts`
 * enforces the same ones on every pull request, because a change to `ui/messages` alone does not
 * start the Android workflow. Both run the cases in `src/test/resources/catalog-cases.json`: a new
 * rule needs a case there and an implementation on both sides.
 */
object MessageCatalog {
    private val resourceName = Regex("[A-Za-z_][A-Za-z0-9_]*")
    private val placeholder = Regex("""\{([A-Za-z_][A-Za-z0-9_]*)\}""")
    private val glossaryMarker = Regex("""\[\[[^\[\]|]+\|([^\[\]]+)]]""")

    private val javaKeywords =
        ("abstract assert boolean break byte case catch char class const continue default do double " +
                "else enum extends false final finally float for goto if implements import instanceof " +
                "int interface long native new null package private protected public return short " +
                "static strictfp super switch synchronized this throw throws transient true try void " +
                "volatile while _")
            .split(" ")
            .toSet()

    /** Every entry of a catalog file except metadata such as `$schema`. */
    fun parse(json: String): Map<String, Any?> {
        val root = JsonSlurper().parseText(json)
        require(root is Map<*, *>) { "a message catalog must be a JSON object" }
        return root.entries.associate { (key, value) -> key.toString() to value }.filterKeys { !it.startsWith("$") }
    }

    /** Why this pair of catalogs cannot become resources; empty when it can. */
    fun problems(en: Map<String, Any?>, de: Map<String, Any?>): List<String> = buildList {
        for ((locale, catalog) in listOf("en" to en, "de" to de)) {
            for ((key, value) in catalog) {
                if (!resourceName.matches(key) || key in javaKeywords) add("$locale: $key is not a valid resource name")
                if (value !is String) add("$locale: $key is not a text")
            }
        }
        (en.keys - de.keys).forEach { add("$it is missing in de") }
        (de.keys - en.keys).forEach { add("$it is missing in en") }
        for (key in en.keys intersect de.keys) {
            val (enNames, deNames) = listOf(en[key], de[key]).map { placeholders(it as? String ?: "").toSet() }
            if (enNames != deNames) add("$key uses different placeholders: en $enNames, de $deNames")
        }
    }

    /** One `strings.xml` for [catalog], numbered after the English texts. */
    fun render(catalog: Map<String, Any?>, en: Map<String, Any?>): String = buildString {
        appendLine("""<?xml version="1.0" encoding="utf-8"?>""")
        appendLine("<resources>")
        for ((key, value) in catalog) {
            val order = placeholders(en.getValue(key) as String)
            // Without this, aapt takes a plain "%" for a broken placeholder.
            val formatted = if (order.isEmpty()) """ formatted="false"""" else ""
            appendLine("""    <string name="$key"$formatted>${convert(value as String, order)}</string>""")
        }
        appendLine("</resources>")
    }

    internal fun convert(text: String, order: List<String>): String {
        var out = glossaryMarker.replace(text) { it.groupValues[1] }
        if (order.isNotEmpty()) {
            out = placeholder.replace(out.replace("%", "%%")) { "%${order.indexOf(it.groupValues[1]) + 1}\$s" }
        }
        out = out.replace("\\", "\\\\").replace("\"", "\\\"").replace("'", "\\'").replace("\n", "\\n")
        out = out.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        // Quoted, so aapt keeps leading and trailing spaces and reads a leading @ or ? as text.
        return "\"$out\""
    }

    private fun placeholders(text: String): List<String> =
        placeholder.findAll(text).map { it.groupValues[1] }.distinct().toList()
}
