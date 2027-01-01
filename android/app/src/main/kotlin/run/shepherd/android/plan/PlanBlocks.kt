package run.shepherd.android.plan

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import run.shepherd.android.api.models.VisualBlockAnnotatedCode
import run.shepherd.android.api.models.VisualBlockApiEndpoint
import run.shepherd.android.api.models.VisualBlockCallout
import run.shepherd.android.api.models.VisualBlockChecklist
import run.shepherd.android.api.models.VisualBlockCode
import run.shepherd.android.api.models.VisualBlockDataModel
import run.shepherd.android.api.models.VisualBlockDiff
import run.shepherd.android.api.models.VisualBlockFileTree
import run.shepherd.android.api.models.VisualBlockMermaid
import run.shepherd.android.api.models.VisualBlockQuestionForm
import run.shepherd.android.api.models.VisualBlockRichText
import run.shepherd.android.api.models.VisualBlockTable
import run.shepherd.android.api.models.VisualBlockWireframe
import run.shepherd.android.server.decode

/** One block of a plan. Untrusted: an agent wrote it. */
sealed interface PlanBlock {
    data class RichText(val block: VisualBlockRichText) : PlanBlock

    data class Callout(val block: VisualBlockCallout) : PlanBlock

    data class Files(val block: VisualBlockFileTree) : PlanBlock

    data class Diff(val block: VisualBlockDiff) : PlanBlock

    data class Code(val block: VisualBlockCode) : PlanBlock

    data class AnnotatedCode(val block: VisualBlockAnnotatedCode) : PlanBlock

    data class Table(val block: VisualBlockTable) : PlanBlock

    data class Checklist(val block: VisualBlockChecklist) : PlanBlock

    data class Mermaid(val block: VisualBlockMermaid) : PlanBlock

    data class Wireframe(val block: VisualBlockWireframe) : PlanBlock

    data class Endpoint(val block: VisualBlockApiEndpoint) : PlanBlock

    data class DataModel(val block: VisualBlockDataModel) : PlanBlock

    data class Form(val block: VisualBlockQuestionForm) : PlanBlock

    /** A block of a known type that isn't what its type says. Shown as missing, never dropped. */
    data object Broken : PlanBlock

    companion object {
        /** In the server's order, without the types this app doesn't know. */
        fun of(blocks: List<JsonElement?>?): List<PlanBlock> = blocks.orEmpty().mapNotNull(::of)

        private fun of(json: JsonElement?): PlanBlock? {
            val block = (json ?: JsonNull) as? JsonObject ?: return Broken
            return try {
                when ((block["type"] as? JsonPrimitive)?.contentOrNull) {
                    "rich-text" -> RichText(decode(block))
                    "callout" -> Callout(decode(block))
                    "file-tree" -> Files(decode(block))
                    "diff" -> Diff(decode(block))
                    "code" -> Code(decode(block))
                    "annotated-code" -> AnnotatedCode(decode(block))
                    "table" -> Table(decode(block))
                    "checklist" -> Checklist(decode(block))
                    "mermaid" -> Mermaid(decode(block))
                    "wireframe" -> Wireframe(decode(block))
                    "api-endpoint" -> Endpoint(decode(block))
                    "data-model" -> DataModel(decode(block))
                    "question-form" -> Form(decode(block))
                    null -> Broken
                    else -> null
                }
            } catch (_: SerializationException) {
                Broken
            } catch (_: IllegalArgumentException) {
                Broken
            }
        }
    }
}
