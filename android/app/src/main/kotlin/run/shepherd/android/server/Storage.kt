package run.shepherd.android.server

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** Something on this phone could not be read or written. */
class StorageException(message: String, cause: Exception? = null) : Exception(message, cause)

/** Replaces the file as a whole, so a crash leaves either the old or the new content. */
internal fun File.replaceWith(bytes: ByteArray) {
    val fresh = File(parentFile, "$name.tmp")
    try {
        Files.createDirectories(parentFile!!.toPath())
        FileOutputStream(fresh).use {
            it.write(bytes)
            it.fd.sync()
        }
        Files.move(fresh.toPath(), toPath(), StandardCopyOption.ATOMIC_MOVE)
    } catch (e: IOException) {
        throw StorageException("could not write $name", e)
    }
}
