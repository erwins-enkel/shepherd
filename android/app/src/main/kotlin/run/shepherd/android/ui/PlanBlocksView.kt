package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.CalloutTone
import run.shepherd.android.api.models.DiffAnnotation
import run.shepherd.android.api.models.FileTreeChange
import run.shepherd.android.api.models.VisualBlockApiEndpoint
import run.shepherd.android.api.models.VisualBlockCallout
import run.shepherd.android.api.models.VisualBlockChecklist
import run.shepherd.android.api.models.VisualBlockDataModel
import run.shepherd.android.api.models.VisualBlockFileTree
import run.shepherd.android.api.models.VisualBlockTable
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.plan.FileTree
import run.shepherd.android.plan.PlanBlock

/** One block of a plan (`IOSVisualBlocksView.swift`). Its HTML and diagrams are never run. */
@Composable
fun PlanBlockView(block: PlanBlock, onOpen: (String) -> Unit, form: @Composable (PlanBlock.Form) -> Unit) {
    when (block) {
        is PlanBlock.RichText -> Markdown(block.block.markdown, onOpen)
        is PlanBlock.Callout -> CalloutView(block.block, onOpen)
        is PlanBlock.Files -> FilesView(block.block)
        is PlanBlock.Diff ->
            Block {
                Title(block.block.path, mono = true)
                Markdown(block.block.summary, onOpen)
                Annotations(block.block.annotations)
                Omitted(R.string.vblock_native_not_rendered)
            }
        is PlanBlock.Code -> Block { Code(block.block.filename, block.block.code, block.block.truncated) }
        is PlanBlock.AnnotatedCode ->
            Block {
                Code(block.block.filename, block.block.code, block.block.truncated)
                Annotations(block.block.annotations)
            }
        is PlanBlock.Table -> TableView(block.block)
        is PlanBlock.Checklist -> ChecklistView(block.block)
        is PlanBlock.Mermaid ->
            Block {
                block.block.caption?.let { Title(it) }
                CodeText(block.block.source)
                Omitted(R.string.vblock_native_not_rendered)
            }
        is PlanBlock.Wireframe ->
            Block {
                block.block.caption?.let { Title(it) }
                Omitted(R.string.vblock_native_wireframe_omitted)
            }
        is PlanBlock.Endpoint -> EndpointView(block.block, onOpen)
        is PlanBlock.DataModel -> DataModelView(block.block)
        is PlanBlock.Form -> form(block)
        PlanBlock.Broken -> Line(stringResource(R.string.android_plan_block_broken), Palette.Amber)
    }
}

@Composable
fun Markdown(source: String, onOpen: (String) -> Unit) =
    MarkdownView(remember(source) { ChatMarkdown.blocks(source) }, onOpen = onOpen)

/** Untrusted text as it is. */
@Composable
fun Line(text: String, color: Color = Palette.Ink, small: Boolean = false) =
    Text(
        text,
        color = color,
        style = if (small) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
    )

@Composable
fun Title(text: String, mono: Boolean = false) =
    Text(
        text,
        Modifier.semantics { heading() },
        color = Palette.Bright,
        fontFamily = if (mono) FontFamily.Monospace else null,
        fontWeight = FontWeight.SemiBold,
        style = MaterialTheme.typography.titleSmall,
    )

@Composable
private fun Block(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) =
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp), content = content)

@Composable
fun Card(line: Color = Palette.Line, content: @Composable ColumnScope.() -> Unit) =
    Block(
        Modifier.background(Palette.Panel, MaterialTheme.shapes.small)
            .border(1.dp, line, MaterialTheme.shapes.small)
            .padding(12.dp),
        content,
    )

@Composable private fun Omitted(text: Int) = Line(stringResource(text), Palette.Muted, small = true)

@Composable
private fun Annotations(annotations: List<DiffAnnotation>?) {
    for (annotation in annotations.orEmpty()) Line("• " + listOfNotNull(annotation.label, annotation.note).joinToString(": "))
}

@Composable
private fun Code(filename: String, code: String?, truncated: Boolean?) {
    Title(filename, mono = true)
    if (code == null) Omitted(R.string.vblock_native_not_rendered) else CodeText(code)
    if (truncated == true) Omitted(R.string.vblock_code_truncated)
}

@Composable
private fun CodeText(code: String) =
    Text(
        code,
        Modifier.fillMaxWidth().background(Palette.Panel2).horizontalScroll(rememberScrollState()).padding(8.dp),
        fontFamily = FontFamily.Monospace,
        softWrap = false,
        style = MaterialTheme.typography.bodySmall,
    )

@Composable
private fun CalloutView(callout: VisualBlockCallout, onOpen: (String) -> Unit) {
    val (label, color) =
        when (callout.tone) {
            CalloutTone.info -> R.string.vblock_callout_info to Palette.Blue
            CalloutTone.decision -> R.string.vblock_callout_decision to Palette.Amber
            CalloutTone.risk -> R.string.vblock_callout_risk to Palette.Red
            CalloutTone.warning -> R.string.vblock_callout_warning to Palette.Amber
            CalloutTone.success -> R.string.vblock_callout_success to Palette.Green
            CalloutTone.unknown_default_open_api -> R.string.vblock_callout_info to Palette.Muted
        }
    Card(color) {
        Text(stringResource(label), color = color, style = MaterialTheme.typography.labelLarge)
        Markdown(callout.markdown, onOpen)
    }
}

@Composable
private fun FilesView(files: VisualBlockFileTree) = Block {
    files.title?.let { Title(it) }
    val rows = remember(files) { FileTree.rows(files.propertyEntries) }
    for (row in rows) {
        val change = row.entry?.let { stringResource(changeText(it.change)) }
        val description = listOfNotNull(row.path, change, row.entry?.note).joinToString(", ")
        Column(
            // Deep folders keep most of a small screen for the name.
            Modifier.padding(start = (12.dp * row.depth).coerceAtMost(60.dp)).clearAndSetSemantics {
                contentDescription = description
            }
        ) {
            Text(
                if (row.entry == null) "▸ ${row.name}" else row.name,
                color = if (row.entry == null) Palette.Muted else Palette.Ink,
                fontFamily = FontFamily.Monospace,
                style = MaterialTheme.typography.bodySmall,
            )
            if (change != null) Line(listOfNotNull(change, row.entry.note).joinToString(" · "), Palette.Muted, small = true)
        }
    }
}

private fun changeText(change: FileTreeChange): Int =
    when (change) {
        FileTreeChange.added -> R.string.vblock_filetree_added
        FileTreeChange.modified -> R.string.vblock_filetree_modified
        FileTreeChange.removed -> R.string.vblock_filetree_removed
        FileTreeChange.renamed -> R.string.vblock_filetree_renamed
        FileTreeChange.unknown_default_open_api -> R.string.android_unknown
    }

/** One card per row, each value under its column's name, so that nothing is wider than the screen. */
@Composable
private fun TableView(table: VisualBlockTable) = Block {
    for (row in table.rows)
        Card {
            row.forEachIndexed { index, cell ->
                Column(Modifier.semantics(mergeDescendants = true) {}) {
                    table.columns.getOrNull(index)?.let { Line(it, Palette.Muted, small = true) }
                    Line(cell)
                }
            }
        }
}

@Composable
private fun ChecklistView(list: VisualBlockChecklist) = Block {
    for (item in list.items)
        Row(Modifier.semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Line(if (item.checked == true) "☑" else "☐", if (item.checked == true) Palette.Green else Palette.Muted)
            Column {
                Line(item.label)
                item.note?.let { Line(it, Palette.Muted, small = true) }
            }
        }
}

@Composable
private fun EndpointView(endpoint: VisualBlockApiEndpoint, onOpen: (String) -> Unit) = Block {
    Title("${endpoint.method} ${endpoint.path}", mono = true)
    if (endpoint.deprecated == true) Line(stringResource(R.string.vblock_apiendpoint_deprecated), Palette.Amber, small = true)
    endpoint.summary?.let { Markdown(it, onOpen) }
    if (!endpoint.params.isNullOrEmpty()) Line(stringResource(R.string.vblock_apiendpoint_params), Palette.Muted, small = true)
    for (param in endpoint.params.orEmpty()) {
        val required = if (param.required == true) stringResource(R.string.vblock_apiendpoint_required) else null
        Line(listOfNotNull("${param.name}: ${param.type}", required, param.note).joinToString(" · "))
    }
    if (!endpoint.responses.isNullOrEmpty())
        Line(stringResource(R.string.vblock_apiendpoint_responses), Palette.Muted, small = true)
    for (response in endpoint.responses.orEmpty())
        Line(listOfNotNull(response.status.toString(), response.description).joinToString(" · "))
}

@Composable
private fun DataModelView(model: VisualBlockDataModel) = Block {
    for (entity in model.entities) {
        Title(entity.name, mono = true)
        for (field in entity.fields) {
            val key = if (field.pk == true) stringResource(R.string.vblock_datamodel_pk) else null
            val foreign = field.fk?.let { "${stringResource(R.string.vblock_datamodel_fk)} $it" }
            Line(listOfNotNull("${field.name}: ${field.type}", key, foreign).joinToString(" · "))
        }
    }
    if (!model.relations.isNullOrEmpty())
        Line(stringResource(R.string.vblock_datamodel_relations), Palette.Muted, small = true)
    for (relation in model.relations.orEmpty()) Line("${relation.from} → ${relation.to} · ${relation.kind}")
}
