package run.shepherd.android.push

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import run.shepherd.android.userAgent

class PushNoteTest {
    private val server = UUID.randomUUID()

    private fun note(json: String) = PushNote.of(json.encodeToByteArray())

    @Test
    fun `reads what the server sends and ignores the rest`() {
        val sent =
            """{"title":"Fix login — needs you","body":"Waiting on your input.","sessionId":"s1","kind":"blocked","tag":"s1","instanceId":"i","badge":2}"""
        assertEquals(PushNote("Fix login — needs you", "Waiting on your input.", "s1", "s1", "i"), note(sent))
    }

    @Test
    fun `what can't be shown is no note`() {
        for (json in listOf("", "null", "[]", "{", """{"body":"x"}""", """{"title":" "}""", """{"title":7,"body":[]}"""))
            assertNull(note(json), json)
    }

    @Test
    fun `alerts about the server or a repo lead to no session`() {
        assertNull(note("""{"title":"Test","sessionId":""}""")!!.session)
        assertNull(note("""{"title":"Merge failed","sessionId":"/home/me/app"}""")!!.session)
        assertEquals("s1", note("""{"title":"x","sessionId":"s1"}""")!!.session)
    }

    @Test
    fun `one session's notes belong together, whoever sent them`() {
        val note = PushNote("a", sessionId = "s1", tag = "s1", instanceId = "i")
        assertEquals(NoteTags.note(server, note), NoteTags.note(UUID.randomUUID(), note))
        assertNotEquals(NoteTags.note(server, note), NoteTags.note(server, note.copy(instanceId = "j")))
        assertEquals("$server", note.copy(instanceId = "").owner(server))
    }

    @Test
    fun `only the same tag of the same server replaces`() {
        val waiting = PushNote("a", sessionId = "s1", tag = "s1")
        assertEquals(NoteTags.note(server, waiting), NoteTags.note(server, waiting.copy(title = "b")))
        assertNotEquals(NoteTags.note(server, waiting), NoteTags.note(server, waiting.copy(tag = "ci:s1")))
        assertNotEquals(NoteTags.note(server, waiting), NoteTags.note(UUID.randomUUID(), waiting))
        assertNotEquals(NoteTags.note(server, waiting), NoteTags.group("$server", "s1"))
    }

    @Test
    fun `the user agent fits into a header`() {
        assertEquals("ShepherdAndroid/0.1.0 (Pixel 9; Android 16)", userAgent("0.1.0", "Pixel 9", "16"))
        assertEquals("ShepherdAndroid/0 (Mbel; Android 16)", userAgent(null, "Möbel\n", "16"))
    }
}
