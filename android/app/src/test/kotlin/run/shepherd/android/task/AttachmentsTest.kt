package run.shepherd.android.task

import java.io.File
import java.io.IOException
import java.io.InputStream
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.UploadException
import run.shepherd.android.server.UploadProblem

class Picked(private val name: String, private val content: String = name, private val size: Long? = null) : PickedFile {
    var opened = 0

    override fun describe() = FileInfo(name, "text/plain", size)

    override fun open(): InputStream = content.byteInputStream().also { opened++ }
}

/** The attachment cases of `ComposeModelCoreTests.swift`, and what a file that must be copied first adds. */
@OptIn(ExperimentalCoroutinesApi::class)
class AttachmentsTest {
    @get:Rule val folder = TemporaryFolder()

    private class Upload(val file: File, val name: String, val onProgress: (Long) -> Unit) {
        val answer = CompletableDeferred<String>()
    }

    private val uploads = mutableListOf<Upload>()
    private var saved = emptyList<Attachment>()
    private var clock = 1_000_000_000L
    private var ids = 0

    private fun TestScope.attachments(from: List<Attachment> = emptyList(), dir: String = "files") =
        Attachments(
            saved = from,
            dir = File(folder.root, dir),
            upload = { file, name, _, onProgress -> Upload(file, name, onProgress).also(uploads::add).answer.await() },
            onChange = { saved = it },
            scope = backgroundScope,
            io = StandardTestDispatcher(testScheduler),
            now = { clock },
            newId = { "id${++ids}" },
        )

    private fun TestScope.finish(upload: Upload = uploads.last(), path: String = "/s/${upload.name}") {
        upload.answer.complete(path)
        runCurrent()
    }

    private fun TestScope.fail(problem: UploadProblem, upload: Upload = uploads.last()) {
        upload.answer.completeExceptionally(UploadException(problem))
        runCurrent()
    }

    private fun files(dir: String = "files") = File(folder.root, dir).list().orEmpty().sorted()

    private fun Attachments.states() = rows.map { it.state }

    @Test
    fun `files are copied at once and uploaded one after the other`() = runTest {
        val all = attachments()
        assertEquals(0, all.add(listOf(Picked("a.txt", "aaaa"), Picked("b.txt", "bbbbbb"))))
        assertEquals(listOf<UploadState>(UploadState.Copying, UploadState.Copying), all.states())
        runCurrent()
        assertEquals(listOf(UploadState.Uploading, UploadState.Queued), all.states())
        assertEquals("aaaa", uploads.single().file.readText())
        assertEquals(UploadProgress(1, 2, 0), all.progress)
        uploads.single().onProgress(2)
        assertEquals(UploadProgress(1, 2, 20), all.progress)
        finish()
        assertEquals(UploadProgress(2, 2, 40), all.progress)
        uploads.last().onProgress(6)
        assertEquals(99, all.progress?.percent, "not done before the server says so")
        finish()
        assertNull(all.progress)
        assertEquals(listOf("/s/a.txt" to "a.txt", "/s/b.txt" to "b.txt"), saved.map { it.path to it.name })
    }

    @Test
    fun `an empty file counts, too`() = runTest {
        val all = attachments()
        all.add(listOf(Picked("empty", "")))
        runCurrent()
        assertEquals(UploadProgress(1, 1, 0), all.progress)
        finish()
        assertEquals(listOf<UploadState>(UploadState.Uploaded), all.states())
    }

    @Test
    fun `a failed upload keeps its file and can be tried again, the rest goes on`() = runTest {
        val all = attachments()
        all.add(listOf(Picked("a"), Picked("b")))
        runCurrent()
        val offline = UploadProblem.Server(ServerProblem.Unreachable)
        fail(offline)
        assertEquals(listOf(UploadState.Failed(offline), UploadState.Uploading), all.states())
        finish()
        assertTrue(all.rows.first().canRetry)
        all.retry("id1")
        runCurrent()
        assertEquals("a", uploads.last().name)
        finish()
        assertEquals(listOf<UploadState>(UploadState.Uploaded, UploadState.Uploaded), all.states())
    }

    @Test
    fun `a removed file is neither uploaded nor kept`() = runTest {
        val all = attachments()
        all.add(listOf(Picked("a"), Picked("b"), Picked("c")))
        runCurrent()
        all.remove("id1")
        all.remove("id3")
        runCurrent()
        assertEquals(listOf("a", "b"), uploads.map { it.name })
        finish(uploads.first())
        assertEquals(listOf("id2"), files())
        assertEquals(listOf(null), saved.map { it.path }, "a late answer changes nothing")
        finish()
        assertEquals(listOf("/s/b"), saved.map { it.path })
    }

    @Test
    fun `removing a file that is still being copied leaves nothing behind`() = runTest {
        val all = attachments()
        all.add(listOf(Picked("a")))
        all.remove("id1")
        runCurrent()
        assertEquals(emptyList(), files())
        assertEquals(emptyList(), uploads)
    }

    @Test
    fun `a file that is too large is refused before it is read`() = runTest {
        val large = Picked("film.mov", size = Attachments.MAX_BYTES + 1)
        val all = attachments()
        all.add(listOf(large))
        runCurrent()
        val row = all.rows.single()
        assertEquals("film.mov" to UploadState.Failed(UploadProblem.TooLarge), row.file.name to row.state)
        assertEquals(0, large.opened)
        assertFalse(row.canRetry)
    }

    @Test
    fun `an unreadable file says so, whatever its app throws`() = runTest {
        for (error in listOf(IOException("gone"), SecurityException("no grant"), IllegalStateException("bug"))) {
            val all = attachments()
            all.add(
                listOf(
                    object : PickedFile {
                        override fun describe() = FileInfo("x", null, null)

                        override fun open() = throw error
                    }
                )
            )
            runCurrent()
            assertEquals(listOf<UploadState>(UploadState.Failed(UploadProblem.Unreadable)), all.states(), "$error")
            assertFalse(all.rows.single().canRetry)
            assertEquals(emptyList(), files())
        }
    }

    @Test
    fun `a task takes ten files`() = runTest {
        val all = attachments()
        assertEquals(0, all.add(List(8) { Picked("$it") }))
        assertEquals(1, all.add(List(3) { Picked("more $it") }))
        assertEquals(10, all.rows.size)
        assertEquals(1, all.add(listOf(Picked("one more"))))
    }

    @Test
    fun `after a restart a file goes on where it was`() = runTest {
        File(folder.root, "files").mkdirs()
        for (name in listOf("done", "waiting", "orphan")) File(folder.root, "files/$name").writeText(name)
        val all =
            attachments(
                listOf(
                    Attachment("done", "d", copied = true, path = "/s/d", uploadedAt = clock),
                    Attachment("half", "h"),
                    Attachment("waiting", "w", copied = true),
                )
            )
        runCurrent()
        assertEquals(
            listOf(UploadState.Uploaded, UploadState.Failed(UploadProblem.Unreadable), UploadState.Uploading),
            all.states(),
        )
        assertEquals("waiting", uploads.single().file.readText())
        assertEquals(listOf("done", "waiting"), files())
    }

    @Test
    fun `what the server deleted by now is uploaded again`() = runTest {
        val all = attachments(listOf(Attachment("1", "a", copied = true, path = "/s/old", uploadedAt = clock)))
        assertFalse(all.renewStale())
        clock += 21 * 3_600_000
        assertTrue(all.renewStale())
        assertNull(saved.single().path)
        runCurrent()
        finish(path = "/s/new")
        assertFalse(all.renewStale())
        assertEquals("/s/new", saved.single().path)
        assertTrue(all.renewAll())
    }

    @Test
    fun `files move to another server and are uploaded there`() = runTest {
        val here = attachments()
        here.add(listOf(Picked("a.txt", "aaaa"), Picked("b.txt"), Picked("big", size = Attachments.MAX_BYTES + 1)))
        assertTrue(here.copying)
        runCurrent()
        assertFalse(here.copying)
        finish()
        val broken = uploads.last()
        val there = attachments(dir = "there")
        here.handTo(there)
        runCurrent()
        assertTrue(broken.answer.isActive, "nobody waits for it any more")
        assertEquals(emptyList<AttachmentRow>() to emptyList(), here.rows to files())
        assertEquals(listOf(UploadState.Uploading, UploadState.Queued, UploadState.Failed(UploadProblem.TooLarge)), there.states())
        assertEquals(listOf("id1", "id2"), files("there"))
        assertEquals("aaaa", uploads.last().file.readText())
        assertNull(saved.first().path)
        finish(path = "/there/a")
        finish(path = "/there/b")
        assertEquals(listOf("/there/a", "/there/b", null), saved.map { it.path })
    }

    @Test
    fun `a file that is gone or was removed meanwhile doesn't move`() = runTest {
        val here = attachments()
        here.add(listOf(Picked("a"), Picked("b")))
        runCurrent()
        File(folder.root, "files/id1").delete()
        val there = attachments(dir = "there")
        here.handTo(there)
        there.remove("id2")
        runCurrent()
        assertEquals(listOf<UploadState>(UploadState.Failed(UploadProblem.Unreadable)), there.states())
        assertEquals(emptyList(), files("there") + files())
    }
}
