package run.shepherd.android.push

import android.content.SharedPreferences
import androidx.core.content.edit
import java.util.UUID
import run.shepherd.android.api.models.PushCategories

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
}
