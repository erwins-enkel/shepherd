package run.shepherd.android.task

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import java.io.FileNotFoundException
import java.io.InputStream

/** A file from one of the system's pickers. */
class ContentFile(private val content: ContentResolver, private val uri: Uri) : PickedFile {
    override fun describe(): FileInfo {
        var name: String? = null
        var size: Long? = null
        content.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
            if (row.moveToFirst()) {
                name = row.getColumnIndex(OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let(row::getString)
                size = row.getColumnIndex(OpenableColumns.SIZE).takeIf { it >= 0 && !row.isNull(it) }?.let(row::getLong)
            }
        }
        return FileInfo(name ?: uri.lastPathSegment ?: "file", content.getType(uri), size)
    }

    override fun open(): InputStream = content.openInputStream(uri) ?: throw FileNotFoundException()
}
