package run.shepherd.android.server

import java.io.File
import java.io.IOException
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl

/** One Shepherd the app talks to. */
data class ServerProfile(
    val baseUrl: HttpUrl,
    /** The operator's own, or [hostName]. */
    val name: String = hostName(baseUrl),
    val id: UUID = UUID.randomUUID(),
    /** The operator wants it in the list. Otherwise it is parked: still signed in, but left alone. */
    val connected: Boolean = true,
    /** Which Shepherd last answered there, once it said so. */
    val identity: Identity? = null,
) {
    /** The address as the operator would type it. */
    val address: String
        get() = baseUrl.toString().removeSuffix("/")

    /** Called [name] from now on, or by its address again when that is blank. */
    fun called(name: String) = copy(name = name.trim().ifEmpty { hostName(baseUrl) })

    companion object {
        /** With the port if it isn't the usual one: two servers can run on one machine. */
        fun hostName(baseUrl: HttpUrl): String =
            if (baseUrl.port == HttpUrl.defaultPort(baseUrl.scheme)) baseUrl.host else "${baseUrl.host}:${baseUrl.port}"
    }
}

/** The known servers, without their tokens. */
class ProfileStore(private val file: File) {
    @Serializable private data class Entry(
        val id: String,
        val name: String,
        val address: String,
        // Missing in what older versions saved.
        val connected: Boolean = true,
        val instance: String? = null,
        val relaysPush: Boolean? = null,
    )

    /** @throws StorageException when the file exists but can't be read, never an empty list instead */
    fun load(): List<ServerProfile> {
        if (!file.exists()) return emptyList()
        return try {
            Json.decodeFromString<List<Entry>>(file.readText()).map {
                ServerProfile(ServerAddress.parse(it.address), it.name, UUID.fromString(it.id), it.connected, it.instance?.let { id -> Identity(id, it.relaysPush) })
            }
        } catch (e: IOException) {
            throw StorageException("could not read ${file.name}", e)
        } catch (e: IllegalArgumentException) {
            // Also what a JSON error is.
            throw StorageException("${file.name} is damaged", e)
        } catch (e: AddressException) {
            throw StorageException("${file.name} holds an address that is not allowed", e)
        }
    }

    /** @throws StorageException */
    fun save(profiles: List<ServerProfile>) {
        val entries = profiles.map { Entry(it.id.toString(), it.name, it.address, it.connected, it.identity?.instance, it.identity?.relaysPush) }
        file.replaceWith(Json.encodeToString(entries).encodeToByteArray())
    }
}
