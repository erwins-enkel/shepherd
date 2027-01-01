package run.shepherd.android.chat

import java.io.File
import java.util.UUID

/** Where the copies of files attached to replies are: one directory per server and session under [root]. */
class ChatFiles(private val root: File) {
    /** Named after a hash, because the session's id comes from the server. */
    fun of(server: UUID, session: String): File =
        File(File(root, server.toString()), UUID.nameUUIDFromBytes(session.encodeToByteArray()).toString())

    /** The directories there are for [server]. */
    fun all(server: UUID): List<File> = File(root, server.toString()).listFiles().orEmpty().toList()

    fun forget(server: UUID) {
        File(root, server.toString()).deleteRecursively()
    }
}
