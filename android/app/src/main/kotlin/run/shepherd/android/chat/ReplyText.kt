package run.shepherd.android.chat

import run.shepherd.android.task.Attachment

/**
 * A reply with files as the agent gets it: the words, then where each file is (`assistantChatMessage` in
 * `ui/src/lib/assistant-chat.ts`). The backticks matter: Claude Code turns a bare image path into a chip and
 * can lose the Enter that follows. Only the agent reads the labels, so they aren't translated.
 */
object ReplyText {
    fun of(draft: String, files: List<Attachment>): String =
        listOf(draft.trim(), files.mapNotNull(::line).joinToString("\n")).filter { it.isNotEmpty() }.joinToString("\n\n")

    private fun line(file: Attachment): String? {
        val path = file.path ?: return null
        val type = file.type.orEmpty().lowercase()
        return when {
            type.startsWith("image/") -> "Attached image: `$path`"
            type.startsWith("video/") ->
                "Attached file: `$path` (screen-recording video — extract keyframes/audio with ffmpeg to view)"
            else -> "Attached file: `$path`"
        }
    }
}
