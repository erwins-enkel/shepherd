package run.shepherd.android.push

import android.content.SharedPreferences
import androidx.core.content.edit
import java.util.UUID
import kotlinx.serialization.SerializationException
import kotlinx.serialization.encodeToString
import run.shepherd.android.api.models.PushCategories
import run.shepherd.android.client.ShepherdJson

/** What must be known about push after a restart. */
interface PushStore {
    /** Whether Android was asked for the permission. It is asked for once only. */
    var asked: Boolean

    /** Every endpoint a server may still send to. */
    fun endpoints(server: UUID): Set<String>

    fun save(server: UUID, endpoints: Set<String>)

    /** The last known choice, for when the server has lost it. */
    fun categories(server: UUID): PushCategories?

    fun save(server: UUID, categories: PushCategories?)

    /** The servers that send to this phone themselves, with their instance ids. See [PushDesk]. */
    fun direct(): Map<UUID, String>

    fun saveDirect(server: UUID, instance: String?)

    /** Whether [server] passes on the notifications of its machines. On until switched off. */
    fun relays(server: UUID): Boolean

    /** Null forgets the choice. */
    fun saveRelays(server: UUID, on: Boolean?)

    /** What was shown last. */
    var delivered: List<Delivered>
}

class SavedPush(private val preferences: SharedPreferences) : PushStore {
    override var asked: Boolean
        get() = preferences.getBoolean("asked", false)
        set(value) = preferences.edit { putBoolean("asked", value) }

    override fun endpoints(server: UUID): Set<String> =
        preferences.getStringSet("$server.endpoints", null).orEmpty().toSet()

    override fun save(server: UUID, endpoints: Set<String>) =
        preferences.edit {
            if (endpoints.isEmpty()) remove("$server.endpoints") else putStringSet("$server.endpoints", endpoints)
        }

    override fun categories(server: UUID): PushCategories? =
        preferences.getStringSet("$server.categories", null)?.let {
            PushCategories(agent = "agent" in it, reviews = "reviews" in it, ci = "ci" in it)
        }

    override fun save(server: UUID, categories: PushCategories?) =
        preferences.edit {
            if (categories == null) remove("$server.categories")
            else
                putStringSet(
                    "$server.categories",
                    setOfNotNull(
                        "agent".takeIf { categories.agent },
                        "reviews".takeIf { categories.reviews },
                        "ci".takeIf { categories.ci },
                    ),
                )
        }

    override fun direct(): Map<UUID, String> =
        preferences.all.entries
            .mapNotNull { (key, value) -> if (key.endsWith(DIRECT) && value is String) UUID.fromString(key.removeSuffix(DIRECT)) to value else null }
            .toMap()

    override fun saveDirect(server: UUID, instance: String?) =
        preferences.edit { if (instance == null) remove("$server$DIRECT") else putString("$server$DIRECT", instance) }

    override fun relays(server: UUID) = preferences.getBoolean("$server.relays", true)

    override fun saveRelays(server: UUID, on: Boolean?) =
        preferences.edit { if (on == null) remove("$server.relays") else putBoolean("$server.relays", on) }

    override var delivered: List<Delivered>
        get() =
            try {
                ShepherdJson.decodeFromString(preferences.getString("delivered", null) ?: "[]")
            } catch (_: SerializationException) {
                // At worst a message shows twice.
                emptyList()
            }
        set(value) = preferences.edit { putString("delivered", ShepherdJson.encodeToString(value)) }

    private companion object {
        const val DIRECT = ".instance"
    }
}
