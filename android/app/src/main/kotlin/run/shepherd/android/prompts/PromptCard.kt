package run.shepherd.android.prompts

import run.shepherd.android.api.models.BlockPrompt
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.BlockReason.Shape
import run.shepherd.android.api.models.PendingPlan

/** What the chat shows of an open menu or (y/n) prompt. */
data class PromptCard(
    val text: String,
    /** The start of the prompt may be missing. */
    val partial: Boolean,
    /** Claude's plan in its approval dialog. */
    val plan: PendingPlan?,
    val yesNo: Boolean,
    /** What can be tapped; empty when only the browser can answer. */
    val options: List<String>,
    /** What an answer names. Null from a server without the route. */
    val prompt: BlockPrompt?,
    /** A newer server could answer this one. */
    val serverOutdated: Boolean,
) {
    val needsBrowser: Boolean
        get() = options.isEmpty() || partial

    /** Text typed into this prompt would answer it: its Enter confirms the selected option. */
    val takesKeys: Boolean
        get() = !yesNo || options.isNotEmpty()

    companion object {
        /** Null for a block that is no prompt. Questions have a form of their own. */
        fun of(block: BlockReason?): PromptCard? {
            if (block == null || block.requests().isNotEmpty()) return null
            if (block.shape != Shape.menu && block.shape != Shape.yesMinusNo) return null
            val prompt = block.prompt
            return PromptCard(
                text = (prompt?.text ?: context(block)).joinToString("\n").trimIndent(),
                partial = prompt?.partial == true,
                plan = block.plan,
                yesNo = block.shape == Shape.yesMinusNo,
                options = if (prompt?.answerable == true) block.options.map { it.label } else emptyList(),
                prompt = prompt,
                serverOutdated = prompt == null && block.options.isNotEmpty(),
            )
        }

        private val OPTION = Regex("""^[\s│|]*[❯>*]?\s*\d+[.)]""")
        private const val CONTEXT_LINES = 6

        /** The question of a server that doesn't send its text (`blockContext` in `chat-timeline.ts`). */
        private fun context(block: BlockReason): List<String> =
            block.context ?: block.tail.takeWhile { !OPTION.containsMatchIn(it) }.takeLast(CONTEXT_LINES)
    }
}
