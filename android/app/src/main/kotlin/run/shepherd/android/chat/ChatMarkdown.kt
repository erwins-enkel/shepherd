package run.shepherd.android.chat

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.commonmark.ext.autolink.AutolinkExtension
import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser

sealed interface TextStyle {
    data object Bold : TextStyle

    data object Italic : TextStyle

    data object Strike : TextStyle

    data object Code : TextStyle

    /** Only ever http(s). */
    data class Web(val url: String) : TextStyle

    /** Opens a session of this server. No Markdown can produce it, only [TaskReferences]. */
    data class Session(val id: String) : TextStyle
}

data class StyledText(val text: String, val spans: List<Span> = emptyList()) {
    /** [end] is the first position after it. */
    data class Span(val start: Int, val end: Int, val style: TextStyle)
}

/** One block below the other. */
data class ChatBlock(
    val content: Content,
    /** In front of the first block of a list item; empty for the item's other blocks. */
    val marker: String? = null,
    /** How far it is indented. */
    val depth: Int = 0,
) {
    sealed interface Content

    data class Prose(val text: StyledText, val heading: Boolean = false) : Content

    data class Preformatted(val text: String) : Content

    /** The first row is the heading. */
    data class Table(val rows: List<List<StyledText>>) : Content

    data object Rule : Content
}

/** Markdown as plain data. Its text comes from an agent, so nothing in it can do more than link to a web page. */
object ChatMarkdown {
    /** Deeper than anyone writes, and shallow enough to walk recursively. */
    private const val MAX_NESTING = 40

    private val parser: Parser =
        Parser.builder()
            .extensions(
                listOf(TablesExtension.create(), StrikethroughExtension.create(), AutolinkExtension.create())
            )
            .maxOpenBlockParsers(MAX_NESTING)
            .maxInlineNesting(MAX_NESTING)
            .build()

    /**
     * [known] are the task names to link, see [TaskReferences.index]. With [breaks] a line break in the
     * source stays one: people write prompts that way.
     */
    fun blocks(source: String, known: Map<String, String> = emptyMap(), breaks: Boolean = false): List<ChatBlock> =
        buildList { Blocks(this, known, breaks).children(parser.parse(source), Place()) }

    private data class Place(val lists: Int = 0, val quotes: Int = 0, val inItem: Boolean = false) {
        val depth
            get() = (lists - 1).coerceAtLeast(0) + quotes
    }

    private class Blocks(
        private val out: MutableList<ChatBlock>,
        private val known: Map<String, String>,
        private val breaks: Boolean,
    ) {
        /** Waits for the first block of its list item. */
        private var marker: String? = null

        fun children(parent: Node, place: Place) = parent.children().forEach { block(it, place) }

        private fun add(content: ChatBlock.Content, place: Place) {
            out += ChatBlock(content, marker ?: if (place.inItem) "" else null, place.depth)
            marker = null
        }

        private fun block(node: Node, place: Place) {
            when (node) {
                is Heading -> add(ChatBlock.Prose(styled(node), heading = true), place)
                is Paragraph -> add(ChatBlock.Prose(styled(node)), place)
                is FencedCodeBlock -> add(ChatBlock.Preformatted(node.literal.trimEnd('\n')), place)
                is IndentedCodeBlock -> add(ChatBlock.Preformatted(node.literal.trimEnd('\n')), place)
                is HtmlBlock -> add(ChatBlock.Prose(StyledText(node.literal)), place)
                is ThematicBreak -> add(ChatBlock.Rule, place)
                is TableBlock -> add(table(node), place)
                is BlockQuote -> children(node, place.copy(quotes = place.quotes + 1))
                is BulletList -> items(node, place) { "•" }
                is OrderedList -> {
                    val first = node.markerStartNumber ?: 1
                    items(node, place) { "${first + it}." }
                }
                else -> children(node, place)
            }
        }

        private fun items(list: Node, place: Place, marker: (Int) -> String) {
            val inside = place.copy(lists = place.lists + 1, inItem = true)
            list.children().filterIsInstance<ListItem>().forEachIndexed { index, item ->
                // An item that opens with a list of its own still shows its marker.
                this.marker?.let { add(ChatBlock.Prose(StyledText("")), place) }
                this.marker = marker(index)
                children(item, inside)
                if (this.marker != null) add(ChatBlock.Prose(StyledText("")), inside)
            }
        }

        private fun table(table: TableBlock) =
            ChatBlock.Table(
                table.children().flatMap { it.children() }.filterIsInstance<TableRow>().map { row ->
                    row.children().map(::styled).toList()
                }.toList()
            )

        private fun styled(node: Node): StyledText {
            val text = StringBuilder()
            val spans = mutableListOf<StyledText.Span>()
            fun walk(node: Node) {
                val start = text.length
                when (node) {
                    is Text -> text.append(node.literal)
                    is Code -> text.append(node.literal)
                    is HtmlInline -> text.append(node.literal)
                    is SoftLineBreak -> text.append(if (breaks) '\n' else ' ')
                    is HardLineBreak -> text.append('\n')
                    // An image's children are its alternative text.
                    else -> node.children().forEach(::walk)
                }
                val style =
                    when (node) {
                        is StrongEmphasis -> TextStyle.Bold
                        is Emphasis -> TextStyle.Italic
                        is Strikethrough -> TextStyle.Strike
                        is Code -> TextStyle.Code
                        is Link -> node.destination?.takeIf { it.toHttpUrlOrNull() != null }?.let { TextStyle.Web(it) }
                        else -> null
                    }
                if (style != null && text.length > start) spans += StyledText.Span(start, text.length, style)
            }
            node.children().forEach(::walk)
            return TaskReferences.link(StyledText(text.toString(), spans), known)
        }
    }
}

private fun Node.children(): Sequence<Node> = generateSequence(firstChild) { it.next }
