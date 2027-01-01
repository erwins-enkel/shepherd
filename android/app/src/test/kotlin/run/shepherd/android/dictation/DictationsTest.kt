package run.shepherd.android.dictation

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest

@OptIn(ExperimentalCoroutinesApi::class)
class DictationsTest {
    private val microphone = FakeMicrophone()
    private val speech = FakeSpeech()
    private val choices = MemoryChoices()
    private var server = false
    private val uploads = mutableListOf<String>()
    private var text = ""

    private fun TestScope.dictations() =
        Dictations(VoicePhone(microphone, speech, choices), { server }, { _, language -> uploads += language; "Server" }, backgroundScope, { currentTime })
            .also {
                assertNull(it.support)
                it.prepare()
                runCurrent()
            }

    private fun agreeToAll() {
        choices.agreed = Disclosure.entries.toSet()
    }

    private fun TestScope.dictate(voice: Dictation) {
        voice.begin()
        runCurrent()
        microphone.record(1)
        advanceTimeBy(1.seconds)
        voice.finish()
        runCurrent()
    }

    @Test
    fun `each place that gets the recording is disclosed once`() = runTest {
        val first = dictations()
        assertEquals(Disclosure.OnDevice, first.disclosure)
        first.agree(Disclosure.OnDevice)
        assertNull(first.disclosure)
        assertNull(dictations().disclosure, "remembered")
        speech.support = SpeechSupport(Recognizer.Online)
        val online = dictations()
        assertEquals(Disclosure.Online, online.disclosure)
        online.agree(Disclosure.Online)
        assertNull(online.disclosure)
    }

    @Test
    fun `without a recognizer only the server is disclosed, and nothing when there is none`() = runTest {
        speech.support = SpeechSupport(Recognizer.None)
        server = true
        assertEquals(Disclosure.ServerOnly, dictations().disclosure)
        server = false
        assertNull(dictations().disclosure)
    }

    @Test
    fun `who declines the speech service is asked again only when the server can't do it`() = runTest {
        speech.support = SpeechSupport(Recognizer.Online)
        server = true
        val dictations = dictations()
        dictations.useServerOnly()
        assertNull(dictations.disclosure)
        dictate(dictations.of("a", { text }) { text = it })
        assertEquals(Triple("Server", 0, listOf("en")), Triple(text, speech.sessions, uploads))
        server = false
        dictations.prepare()
        runCurrent()
        assertEquals(Disclosure.Online, dictations.disclosure)
        dictations.agree(Disclosure.Online)
        assertEquals(false, choices.serverOnly)
    }

    @Test
    fun `without the plugin the phone's text stays and nothing is uploaded`() = runTest {
        agreeToAll()
        dictate(dictations().of("a", { text }) { text = it })
        assertEquals("word1" to 0, text to uploads.size)
    }

    @Test
    fun `another language is checked and remembered`() = runTest {
        val dictations = dictations()
        dictations.speak("de-DE")
        assertNull(dictations.support)
        runCurrent()
        assertEquals("de-DE" to 2, choices.language to speech.checks)
        dictations.download()
        assertEquals(listOf("de-DE"), speech.downloads)
    }

    @Test
    fun `a draft keeps its dictation`() = runTest {
        val dictations = dictations()
        val voice = dictations.of("a", { text }) { text = it }
        assertSame(voice, dictations.of("a", { "" }) {})
    }

    @Test
    fun `the language can change while another draft is being written`() = runTest {
        agreeToAll()
        val dictations = dictations()
        speech.ready = CompletableDeferred()
        val voice = dictations.of("a", { text }) { text = it }
        dictate(voice)
        assertEquals(Dictation.State.Finalizing, voice.state)
        dictations.speak("de-DE")
        runCurrent()
        assertEquals(null to 1, dictations.support to speech.checks)
        speech.ready?.complete(Unit)
        runCurrent()
        assertEquals("word1", text)
        assertEquals(speech.support to 2, dictations.support to speech.checks)
    }

    @Test
    fun `a recording waits for the check`() = runTest {
        agreeToAll()
        val dictations = dictations()
        speech.checking = CompletableDeferred()
        dictations.prepare()
        val voice = dictations.of("a", { text }) { text = it }
        voice.begin()
        advanceTimeBy(1.seconds)
        assertEquals(Dictation.State.Arming to 0, voice.state to microphone.opened)
        speech.checking?.complete(Unit)
        runCurrent()
        assertEquals(Dictation.State.Recording to 1, voice.state to microphone.opened)
    }

    @Test
    fun `a recognizer the check just found is disclosed before it hears anything`() = runTest {
        val dictations = dictations()
        dictations.agree(Disclosure.OnDevice)
        speech.checking = CompletableDeferred()
        speech.support = SpeechSupport(Recognizer.Online)
        dictations.prepare()
        val voice = dictations.of("a", { text }) { text = it }
        voice.begin()
        runCurrent()
        speech.checking?.complete(Unit)
        runCurrent()
        assertEquals(Triple(Dictation.State.Idle, null, Disclosure.Online), Triple(voice.state, voice.notice, dictations.asking))
        assertEquals(0 to 0, microphone.opened to speech.sessions)
        dictations.agree(Disclosure.Online)
        dictate(voice)
        assertEquals("word1", text)
    }

    @Test
    fun `a draft keeps its dictation, a detached one is new each time`() = runTest {
        val dictations = dictations()
        assertSame(dictations.of("a", { text }, { text = it }), dictations.of("a", { text }, { text = it }))
        assertNotSame(dictations.detached({ text }, { text = it }), dictations.detached({ text }, { text = it }))
    }
}
