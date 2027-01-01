package run.shepherd.android.push

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import run.shepherd.android.client.ShepherdJson

/** What the server sends, as `PushPayload` in src/push.ts. */
@Serializable
data class PushNote(val title: String, val body: String = "", val sessionId: String = "", val tag: String = "", val instanceId: String = "") {
    /** The session it is about. Null for alerts about the server or, named by its path, a repo. */
    val session: String?
        get() = sessionId.takeUnless { it.isEmpty() || it.startsWith("/") }

    /** Whose session it is. Null from a server too old to say. */
    val instance: String?
        get() = instanceId.ifBlank { null }

    /** What its notification belongs to: the server of the session, else the one that sent it. */
    fun owner(sender: UUID): String = instance ?: sender.toString()

    companion object {
        /** Null when it can't be read. The content is never logged. */
        fun of(content: ByteArray): PushNote? =
            try {
                ShepherdJson.decodeFromString<PushNote>(content.decodeToString()).takeIf { it.title.isNotBlank() }
            } catch (_: SerializationException) {
                null
            }
    }
}

/** How notifications of several servers and sessions are told apart, whichever server sent them. */
object NoteTags {
    /** A later note with the same tag replaces the earlier one. */
    fun note(sender: UUID, note: PushNote) = "${note.owner(sender)}/note/${note.tag.ifEmpty { note.sessionId }}"

    fun group(owner: String, session: String) = "$owner/session/$session"
}
