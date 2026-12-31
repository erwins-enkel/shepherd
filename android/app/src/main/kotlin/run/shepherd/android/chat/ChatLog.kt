package run.shepherd.android.chat

import run.shepherd.android.api.models.SessionMessages

/** The conversation as the screen shows it, Markdown included. Too much work for the main thread. */
data class ChatLog(
    val items: List<Item>,
    /** Sends below every row. */
    val tail: List<ChatTimeline.Pending>,
    /** Why the server has no transcript to read. */
    val unavailable: SessionMessages.Unavailable?,
) {
    data class Item(
        val row: ChatTimeline.Row,
        val mark: ChatTimeline.Mark,
        /** Only for what is written in Markdown: the agent's messages and the initial prompt. */
        val blocks: List<ChatBlock>,
        /** Sends that sit above this row. */
        val before: List<ChatTimeline.Pending>,
    )

    companion object {
        /** [known] are the task names to link, see [TaskReferences.index]. */
        fun of(state: ChatState, known: Map<String, String>): ChatLog {
            val messages = state.messages
            val rows = ChatTimeline.rows(ChatTimeline.entries(messages?.messages.orEmpty()), messages?.tools.orEmpty())
            val marks = ChatTimeline.ledger(rows)
            val slots = ChatTimeline.waitingSlots(rows, state.waiting)
            return ChatLog(
                rows.mapIndexed { index, row ->
                    val entry = row.entry
                    val markdown = entry != null && (entry.kind == ChatTimeline.Kind.Assistant || entry.initial)
                    val blocks =
                        if (markdown) ChatMarkdown.blocks(entry.text, known, breaks = entry.initial) else emptyList()
                    Item(row, marks[index], blocks, slots.before[index])
                },
                slots.tail,
                messages?.unavailable,
            )
        }
    }
}
