package run.shepherd.android.task

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.io.File
import java.io.InputStream
import kotlin.time.Duration.Companion.hours
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import run.shepherd.android.server.UploadException
import run.shepherd.android.server.UploadProblem

/** An attached file as it is kept with the draft. Its copy on this phone is named after [id]. */
@Serializable
data class Attachment(
    val id: String,
    val name: String = "",
    val type: String? = null,
    val size: Long = 0,
    /** The copy on this phone is complete. */
    val copied: Boolean = false,
    /** Where the server keeps it since [uploadedAt]; null while it doesn't. */
    val path: String? = null,
    val uploadedAt: Long = 0,
)

data class FileInfo(val name: String, val type: String?, /** Null when unknown. */ val size: Long?)

/** A file the operator picked, readable only for a while. Both calls block and may throw anything. */
interface PickedFile {
    fun describe(): FileInfo

    fun open(): InputStream
}

sealed interface UploadState {
    /** The picked file is being copied to this app. */
    data object Copying : UploadState

    data object Queued : UploadState

    data object Uploading : UploadState

    data object Uploaded : UploadState

    data class Failed(val problem: UploadProblem) : UploadState
}

/** One attached file. Its properties are snapshot state. */
class AttachmentRow internal constructor(file: Attachment, state: UploadState) {
    val id = file.id
    var file by mutableStateOf(file)
        internal set

    var state by mutableStateOf(state)
        internal set

    /** Bytes of the current upload. */
    var sent by mutableLongStateOf(0)
        internal set

    @Volatile internal var removed = false

    val pending: Boolean
        get() = state == UploadState.Copying || state == UploadState.Queued || state == UploadState.Uploading

    val canRetry: Boolean
        get() = file.copied && (state as? UploadState.Failed)?.problem.let { it != null && it != UploadProblem.TooLarge }
}

/** The file being sent, out of how many, and how much of all of them is on the server. */
data class UploadProgress(val current: Int, val total: Int, val percent: Int)

/**
 * The files of one draft (`AttachmentModel.swift`): copied to this app at once, because a picked file
 * can be read only for a while, and then uploaded one after the other. Used from the main thread only.
 */
class Attachments(
    saved: List<Attachment>,
    private val dir: File,
    private val upload: suspend (File, String, String?, (Long) -> Unit) -> String,
    private val onChange: (List<Attachment>) -> Unit,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val now: () -> Long,
    private val newId: () -> String,
) {
    var rows by mutableStateOf(saved.map(::restored))
        private set

    private var uploading: Job? = null

    init {
        scope.launch {
            withContext(io) {
                // Left behind when the app ended before it could delete them. New rows come before their files.
                dir.listFiles()?.forEach { file -> if (rows.none { it.id == file.name }) file.delete() }
            }
        }
        uploadNext()
    }

    /** A picked file is readable only here and now, so nothing can move yet. */
    val copying: Boolean
        get() = rows.any { it.state == UploadState.Copying }

    val progress: UploadProgress?
        get() {
            val rows = rows
            val current = rows.indexOfFirst { it.state == UploadState.Uploading || it.state == UploadState.Queued }
            if (current < 0) return null
            val sending = rows.filter { it.state !is UploadState.Failed && it.state != UploadState.Copying }
            val total = sending.sumOf { it.file.size }
            val sent =
                sending.sumOf {
                    when (it.state) {
                        UploadState.Uploaded -> it.file.size
                        UploadState.Uploading -> minOf(it.sent, it.file.size)
                        else -> 0
                    }
                }
            // Not done until the server confirmed the last one.
            val percent = if (total == 0L) 0 else (sent * 100 / total).toInt().coerceAtMost(99)
            return UploadProgress(current + 1, rows.size, percent)
        }

    /** Returns how many were left out because only [MAX_FILES] go together. */
    fun add(files: List<PickedFile>): Int {
        val added = files.take(MAX_FILES - rows.size).map { AttachmentRow(Attachment(newId()), UploadState.Copying) to it }
        rows = rows + added.map { it.first }
        changed()
        scope.launch {
            for ((row, file) in added) {
                if (row.removed) continue
                val copied = withContext(io) { copy(row, file) { isActive && !row.removed } }
                if (row.removed) continue
                when (copied) {
                    is Copied.Done -> {
                        row.file = row.file.copy(name = copied.info.name, type = copied.info.type, size = copied.size, copied = true)
                        row.state = UploadState.Queued
                    }
                    is Copied.Failed -> {
                        copied.name?.let { row.file = row.file.copy(name = it) }
                        row.state = UploadState.Failed(copied.problem)
                    }
                }
                changed()
                uploadNext()
            }
        }
        return files.size - added.size
    }

    private sealed interface Copied {
        data class Done(val info: FileInfo, val size: Long) : Copied

        data class Failed(val name: String?, val problem: UploadProblem) : Copied
    }

    private fun copy(row: AttachmentRow, file: PickedFile, wanted: () -> Boolean): Copied {
        val target = File(dir, row.id)
        var name: String? = null
        fun failed(problem: UploadProblem): Copied {
            target.delete()
            return Copied.Failed(name, problem)
        }
        return try {
            val info = file.describe()
            name = info.name
            if ((info.size ?: 0) > MAX_BYTES) return failed(UploadProblem.TooLarge)
            dir.mkdirs()
            var size = 0L
            target.outputStream().use { output ->
                file.open().use { input ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val count = input.read(buffer)
                        if (count < 0) break
                        size += count
                        if (size > MAX_BYTES) return failed(UploadProblem.TooLarge)
                        if (!wanted()) return failed(UploadProblem.Unreadable)
                        output.write(buffer, 0, count)
                    }
                }
            }
            Copied.Done(info, size)
        } catch (_: Exception) {
            // Whatever the app that owns the file throws, or a full disk.
            failed(UploadProblem.Unreadable)
        }
    }

    fun retry(id: String) {
        val row = rows.firstOrNull { it.id == id && it.canRetry } ?: return
        row.state = UploadState.Queued
        uploadNext()
    }

    fun remove(id: String) {
        val row = rows.firstOrNull { it.id == id } ?: return
        drop(listOf(row))
        uploadNext()
    }

    fun clear() = drop(rows)

    /** Moves all files to [other], whose server doesn't have them yet. Not while [copying]. */
    fun handTo(other: Attachments) {
        uploading?.cancel()
        uploading = null
        other.adopt(rows, dir)
        rows = emptyList()
        changed()
    }

    private fun adopt(files: List<AttachmentRow>, from: File) {
        val moving =
            files.map { old ->
                // Its copy counts once it is here. One that never had a copy stays what it was.
                val file = old.file.copy(copied = false, path = null, uploadedAt = 0)
                AttachmentRow(file, if (old.file.copied) UploadState.Copying else old.state)
            }
        rows = rows + moving
        changed()
        scope.launch {
            for (row in moving) {
                if (row.state != UploadState.Copying) continue
                val moved =
                    withContext(io) {
                        dir.mkdirs()
                        val here = File(dir, row.id)
                        val moved = File(from, row.id).renameTo(here)
                        if (row.removed) here.delete()
                        moved
                    }
                if (row.removed) continue
                row.file = row.file.copy(copied = moved)
                row.state = if (moved) UploadState.Queued else UploadState.Failed(UploadProblem.Unreadable)
                changed()
                uploadNext()
            }
        }
    }

    private fun drop(gone: List<AttachmentRow>) {
        for (row in gone) {
            row.removed = true
            if (row.state == UploadState.Uploading) {
                uploading?.cancel()
                uploading = null
            }
        }
        rows = rows - gone.toSet()
        changed()
        scope.launch(io) { for (row in gone) File(dir, row.id).delete() }
    }

    /** Uploads again what the server may have deleted by now. False when there is nothing to do. */
    fun renewStale(): Boolean = renew { now() - it.uploadedAt !in 0..KEPT_BY_SERVER.inWholeMilliseconds }

    /** Uploads again everything the server had. */
    fun renewAll(): Boolean = renew { true }

    private fun renew(which: (Attachment) -> Boolean): Boolean {
        val again = rows.filter { it.state == UploadState.Uploaded && which(it.file) }
        for (row in again) {
            row.file = row.file.copy(path = null)
            row.state = UploadState.Queued
        }
        if (again.isEmpty()) return false
        changed()
        uploadNext()
        return true
    }

    private fun restored(file: Attachment): AttachmentRow =
        AttachmentRow(
            file,
            when {
                !file.copied -> UploadState.Failed(UploadProblem.Unreadable)
                file.path != null -> UploadState.Uploaded
                else -> UploadState.Queued
            },
        )

    private fun uploadNext() {
        if (uploading?.isActive == true) return
        val row = rows.firstOrNull { it.state == UploadState.Queued } ?: return
        row.sent = 0
        row.state = UploadState.Uploading
        uploading =
            scope.launch {
                row.state =
                    try {
                        val path = upload(File(dir, row.id), row.file.name, row.file.type) { row.sent = it }
                        row.file = row.file.copy(path = path, uploadedAt = now())
                        UploadState.Uploaded
                    } catch (e: UploadException) {
                        UploadState.Failed(e.problem)
                    }
                changed()
                uploading = null
                uploadNext()
            }
    }

    private fun changed() = onChange(rows.map { it.file })

    companion object {
        /** The server's own limits (`MAX_IMAGES`, `MAX_UPLOAD_BYTES`). */
        const val MAX_FILES = 10
        const val MAX_BYTES = 250L * 1024 * 1024

        /** It deletes unused uploads after 24 hours; this leaves time for the start. */
        private val KEPT_BY_SERVER = 20.hours
    }
}
