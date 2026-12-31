package run.shepherd.android.push

import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import run.shepherd.android.client.ShepherdJson

/** What the server sends, as `PushPayload` in src/push.ts. */
@Serializable
data class PushNote(val title: String, val body: String = "", val sessionId: String = "", val tag: String = "") {
    /** The session it is about. Null for alerts about the server or, named by its path, a repo. */
    val session: String?
        get() = sessionId.takeUnless { it.isEmpty() || it.startsWith("/") }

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

/** How notifications of several servers and sessions are told apart. */
object NoteTags {
    /** A later note with the same tag replaces the earlier one. */
    fun note(server: UUID, note: PushNote) = "${server(server)}note/${note.tag.ifEmpty { note.sessionId }}"

    fun group(server: UUID, session: String) = "${server(server)}session/$session"

    /** What all tags of a server start with. */
    fun server(server: UUID) = "$server/"
}
