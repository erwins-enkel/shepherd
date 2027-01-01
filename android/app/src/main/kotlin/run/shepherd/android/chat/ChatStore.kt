package run.shepherd.android.chat

import android.content.SharedPreferences
import androidx.core.content.edit
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import run.shepherd.android.task.Attachment

/** What must not get lost when the system ends the app. */
@Serializable
data class SavedChat(
    val draft: String = "",
    /** Sent, but not in the transcript yet. */
    val waiting: List<ChatTimeline.Pending> = emptyList(),
    /** Left the phone, and nobody knows whether it arrived. Its text is still in [draft] and [attachments]. */
    val unconfirmed: ChatTimeline.Pending? = null,
    val attachments: List<Attachment> = emptyList(),
    /** The same for a saved steer, which was never part of the draft. */
    val unconfirmedSteer: ChatTimeline.Pending? = null,
)

interface ChatStore {
    val files: ChatFiles

    fun load(server: UUID, session: String): SavedChat

    fun save(server: UUID, session: String, chat: SavedChat)

    /** Everything about one server, attached files included. */
    fun forget(server: UUID)
}

class SavedChats(private val preferences: SharedPreferences, override val files: ChatFiles) : ChatStore {
    override fun load(server: UUID, session: String): SavedChat {
        val json = preferences.getString(key(server, session), null) ?: return SavedChat()
        return try {
            Json.decodeFromString<SavedChat>(json)
        } catch (_: SerializationException) {
            // Written by another version of the app.
            SavedChat()
        }
    }

    override fun save(server: UUID, session: String, chat: SavedChat) =
        preferences.edit {
            if (chat == SavedChat()) remove(key(server, session))
            else putString(key(server, session), Json.encodeToString(chat))
        }

    override fun forget(server: UUID) {
        preferences.edit { preferences.all.keys.filter { it.startsWith("$server ") }.forEach(::remove) }
        files.forget(server)
    }

    private fun key(server: UUID, session: String) = "$server $session"
}
