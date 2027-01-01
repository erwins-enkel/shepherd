package run.shepherd.android.task

import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.server.UploadProblem

@OptIn(ExperimentalCoroutinesApi::class)
class CameraPhotoTest {
    @get:Rule val folder = TemporaryFolder()

    private fun taken(content: String = "with place"): File =
        CameraPhoto.newFile(folder.root, 0).apply { writeText(content) }

    @Test
    fun `the place is removed before the photo is read, and the file is gone afterwards`() {
        val file = taken()
        val photo = CameraPhoto(file) { it.writeText("without") }
        assertEquals(FileInfo(file.name, "image/jpeg", file.length()), photo.describe())
        assertTrue(Regex("camera-[0-9a-f-]{36}\\.jpg").matches(file.name), file.name)
        assertEquals("without", photo.open().use { it.readBytes().decodeToString() })
        assertFalse(file.exists())
    }

    @Test
    fun `a photo that was never written fails`() {
        assertFailsWith<FileNotFoundException> { CameraPhoto(taken("")) {}.describe() }
        assertFailsWith<FileNotFoundException> { CameraPhoto(File(folder.root, "gone.jpg")) {}.describe() }
    }

    @Test
    fun `a photo that keeps its place is not uploaded`() = runTest {
        var uploads = 0
        val attachments =
            Attachments(
                saved = emptyList(),
                dir = File(folder.root, "attachments"),
                upload = { _, _, _, _ -> "/uploaded".also { uploads++ } },
                onChange = {},
                scope = this,
                io = StandardTestDispatcher(testScheduler),
                now = { 0 },
                newId = { "id" },
            )
        attachments.add(listOf(CameraPhoto(taken()) { throw IOException() }))
        runCurrent()
        assertEquals(UploadState.Failed(UploadProblem.Unreadable), attachments.rows.single().state)
        assertEquals(0, uploads)
    }

    @Test
    fun `a new photo takes the place of those left behind`() {
        val now = 1_000_000_000L
        fun left(ago: Long) = taken().apply { setLastModified(now - ago) }
        val old = left(61.minutes.inWholeMilliseconds)
        val recent = left(59.minutes.inWholeMilliseconds)
        CameraPhoto.newFile(folder.root, now)
        assertFalse(old.exists())
        assertTrue(recent.exists())
    }
}
