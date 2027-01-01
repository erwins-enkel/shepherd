package run.shepherd.android.chat

import kotlin.test.Test
import kotlin.test.assertEquals
import run.shepherd.android.task.Attachment

class ReplyTextTest {
    private fun file(path: String?, type: String?) = Attachment("id", "name", type, path = path)

    @Test
    fun `words come first, then a line per file with its path in backticks`() {
        val image = file("/w/1.png", "image/png")
        assertEquals("go on", ReplyText.of(" go on\n", emptyList()))
        assertEquals("Attached image: `/w/1.png`", ReplyText.of(" ", listOf(image)))
        assertEquals(
            """
            look

            Attached image: `/w/1.png`
            Attached file: `/w/2.mp4` (screen-recording video — extract keyframes/audio with ffmpeg to view)
            Attached file: `/w/3.bin`
            """
                .trimIndent(),
            ReplyText.of("look", listOf(image, file("/w/2.mp4", "Video/mp4"), file("/w/3.bin", null))),
        )
    }
}
