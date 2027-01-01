package run.shepherd.android.chat

import run.shepherd.android.api.models.SessionMessages

/** "Show in Chat": the way to the tool call [call] (`IOSChatModel.requestReveal`). */
data class ChatJump(
    /** Null when the artifact doesn't say which call published it. */
    val call: String?,
    /** Tells two jumps to the same call apart. */
    val request: Int,
    val phase: Phase,
) {
    enum class Phase {
        /** Not among the calls read so far. The next read decides. */
        Looking,
        Found,
        /** The server only passes on the newest calls. */
        Missing,
    }

    /** What [messages] say about it. [fresh]: they were read after the jump began. */
    fun lookIn(messages: SessionMessages?, fresh: Boolean): ChatJump =
        when {
            phase != Phase.Looking -> this
            call.isNullOrEmpty() -> copy(phase = Phase.Missing)
            messages?.tools.orEmpty().any { it.toolUseId == call } -> copy(phase = Phase.Found)
            fresh -> copy(phase = Phase.Missing)
            else -> this
        }
}
