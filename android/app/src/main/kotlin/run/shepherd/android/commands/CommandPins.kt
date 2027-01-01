package run.shepherd.android.commands

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.core.content.edit
import java.util.UUID
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.herd.HerdLens

/** The pinned rows by [CommandRow.key], in the order they were pinned (`IOSCommandBarPins.swift`). */
class CommandPins(private val preferences: SharedPreferences) {
    enum class Change { Pinned, Unpinned, Full }

    var keys by mutableStateOf(read())
        private set

    private fun read(): List<String> {
        val stored = preferences.getString(KEY, null) ?: return emptyList()
        // Pins are a convenience: what can't be read is as good as none.
        val list =
            try {
                Json.parseToJsonElement(stored) as? JsonArray
            } catch (_: SerializationException) {
                null
            }
        return list.orEmpty().mapNotNull { (it as? JsonPrimitive)?.takeIf { text -> text.isString }?.content }.filter { it.isNotEmpty() }.distinct().take(MAX)
    }

    fun toggle(key: String): Change {
        if (key in keys) {
            write(keys - key)
            return Change.Unpinned
        }
        if (keys.size >= MAX) return Change.Full
        write(keys + key)
        return Change.Pinned
    }

    /** Lets go of pins that lead nowhere anymore. */
    fun prune(sources: CommandPinSources) {
        val kept = keys.filter(sources::keeps)
        if (kept.size != keys.size) write(kept)
    }

    private fun write(next: List<String>) {
        keys = next
        preferences.edit { putString(KEY, JsonArray(next.map(::JsonPrimitive)).toString()) }
    }

    companion object {
        const val MAX = 9
        const val KEY = "pins"
    }
}

/**
 * The sessions of each server whose list is up to date. A server without an entry is out of reach or wasn't
 * read yet, so nothing of it counts as gone.
 */
data class CommandPinSources(val sessions: Map<UUID, Set<String>> = emptyMap()) {
    fun keeps(key: String): Boolean {
        val id = key.drop(2)
        return when (key.take(2)) {
            "s:" -> {
                val server = server(id.substringBefore('/')) ?: return false
                '/' in id && sessions[server]?.contains(id.substringAfter('/')) != false
            }
            // They follow from the sessions there are right now.
            "r:" -> true
            "l:" -> HerdLens.entries.any { it.name == id }
            "c:" -> id in COMMANDS
            else -> false
        }
    }

    private fun server(id: String): UUID? =
        try {
            UUID.fromString(id)
        } catch (_: IllegalArgumentException) {
            null
        }

    private companion object {
        val COMMANDS = setOf("newTask", "nextNeedsYou", "servers", "shelve", "unshelve")
    }
}
