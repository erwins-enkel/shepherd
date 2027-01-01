package run.shepherd.android.task

import androidx.exifinterface.media.ExifInterface
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.InputStream
import java.util.UUID
import kotlin.time.Duration.Companion.hours

/** A photo the camera app wrote into [file]. It can be read once: the file is deleted when that is done. */
class CameraPhoto(private val file: File, private val removePlace: (File) -> Unit = ::removePlaceTags) : PickedFile {
    override fun describe(): FileInfo {
        // Some camera apps report a photo they didn't write.
        if (file.length() == 0L) throw FileNotFoundException()
        return FileInfo(file.name, "image/jpeg", file.length())
    }

    override fun open(): InputStream {
        removePlace(file)
        return object : FileInputStream(file) {
            override fun close() {
                super.close()
                file.delete()
            }
        }
    }

    companion object {
        /** In the app's cache. The camera app gets access to this directory's files only (`res/xml/file_paths.xml`). */
        const val DIRECTORY = "camera"

        /** Longer than taking a photo and copying it takes. */
        private val KEEP = 1.hours

        /** Where the next photo goes. Photos that were never read, because the app ended meanwhile, are deleted. */
        fun newFile(cache: File, now: Long): File {
            val dir = File(cache, DIRECTORY)
            dir.mkdirs()
            dir.listFiles()?.forEach { if (now - it.lastModified() > KEEP.inWholeMilliseconds) it.delete() }
            return File(dir, "camera-${UUID.randomUUID()}.jpg")
        }
    }
}

private val PLACE_TAGS =
    listOf(
        ExifInterface.TAG_GPS_LATITUDE,
        ExifInterface.TAG_GPS_LATITUDE_REF,
        ExifInterface.TAG_GPS_LONGITUDE,
        ExifInterface.TAG_GPS_LONGITUDE_REF,
        ExifInterface.TAG_GPS_ALTITUDE,
        ExifInterface.TAG_GPS_ALTITUDE_REF,
        ExifInterface.TAG_GPS_DEST_LATITUDE,
        ExifInterface.TAG_GPS_DEST_LATITUDE_REF,
        ExifInterface.TAG_GPS_DEST_LONGITUDE,
        ExifInterface.TAG_GPS_DEST_LONGITUDE_REF,
        ExifInterface.TAG_GPS_AREA_INFORMATION,
        ExifInterface.TAG_GPS_PROCESSING_METHOD,
    )

/** The camera app may note where a photo was taken. Throws when that can't be removed. */
private fun removePlaceTags(file: File) {
    val exif = ExifInterface(file)
    val there = PLACE_TAGS.filter(exif::hasAttribute)
    if (there.isEmpty()) return
    for (tag in there) exif.setAttribute(tag, null)
    exif.saveAttributes()
}
