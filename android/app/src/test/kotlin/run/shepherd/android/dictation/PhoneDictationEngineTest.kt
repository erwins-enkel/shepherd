package run.shepherd.android.dictation

import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.dictation.ClipAudio.Companion.bytes

/** The cases of `IOSDictationTests.swift` that aren't about Apple's audio session and callbacks. */
@OptIn(ExperimentalCoroutinesApi::class)
class PhoneDictationEngineTest {
    private val microphone = FakeMicrophone()
    private val speech = FakeSpeech()
    private var whisper: Boolean? = null
    private val events = mutableListOf<DictationEvent>()
    private val lock = Mutex()

    private fun TestScope.engine() =
        PhoneDictationEngine(microphone, speech, { speech.support.recognizer }, { whisper }, lock, backgroundScope)

    private suspend fun PhoneDictationEngine.start() = start("en-US") { events += it }

    @Test
    fun `every phone and server gets its route`() {
        assertEquals(Route.Shared, Route.of(Recognizer.OnDevice, true, null))
        assertEquals(Route.Shared, Route.of(Recognizer.Online, true, true))
        assertEquals(Route.ServerOnly, Route.of(Recognizer.Online, false, true))
        assertEquals(Route.PhoneOnly, Route.of(Recognizer.OnDevice, false, null))
        assertEquals(Route.PhoneOnly, Route.of(Recognizer.OnDevice, false, false))
        assertEquals(Route.ServerOnly, Route.of(Recognizer.None, true, null))
        assertEquals(Route.None, Route.of(Recognizer.None, true, false))
    }

    @Test
    fun `the clip has the header of the web app`() {
        val wav = clip(1, 2, 3, 4).wav()
        assertEquals(48, wav.size)
        assertEquals("RIFF", wav.decodeToString(0, 4))
        assertContentEquals(byteArrayOf(40, 0, 0, 0), wav.copyOfRange(4, 8))
        assertContentEquals(byteArrayOf(-128, 62, 0, 0), wav.copyOfRange(24, 28))
        assertContentEquals(byteArrayOf(4, 0, 0, 0, 1, 2, 3, 4), wav.copyOfRange(40, 48))
    }

    @Test
    fun `a slow recognizer hears everything from the start`() = runTest {
        speech.ready = CompletableDeferred()
        val engine = engine()
        engine.start()
        assertTrue(microphone.on, "recording doesn't wait for the recognizer")
        microphone.record(7, 1)
        runCurrent()
        val recording = async { engine.finish() }
        runCurrent()
        assertFalse(microphone.on)
        assertFalse(recording.isCompleted)
        speech.ready?.complete(Unit)
        assertEquals("word7", recording.await().text)
        assertTrue(recording.await().complete)
    }

    @Test
    fun `a recognizer that hangs doesn't cost the recording`() = runTest {
        speech.ready = CompletableDeferred()
        val engine = engine()
        engine.start()
        microphone.record(7)
        val recording = engine.finish()
        assertEquals(8_000, currentTime)
        assertEquals(listOf(1 to false), recording.clips.map { it.audio.size to it.complete })
        assertEquals(1, speech.stopped)
    }

    @Test
    fun `a long recording becomes clips, each with its own text`() = runTest {
        val engine = engine()
        engine.start()
        val second = 1.seconds.bytes
        repeat(60) { microphone.sound(Sound.Audio(ByteArray(second) { _ -> it.toByte() }, 0f)) }
        val recording = engine.finish()
        assertEquals(listOf(55 * second to "word0", 5 * second to "word55"), recording.clips.map { it.audio.size to it.text })
        assertEquals("word0 word55" to true, recording.text to recording.complete)
        assertEquals(DictationEvent.Checkpoint("word0 word55"), events.last())
    }

    @Test
    fun `when the recognizer breaks off, the server still gets the recording`() = runTest {
        for (known in listOf(true, null)) {
            whisper = known
            events.clear()
            speech.failure = CompletableDeferred()
            val engine = engine()
            engine.start()
            runCurrent()
            speech.failure.complete(Unit)
            microphone.record(1)
            runCurrent()
            assertTrue(DictationEvent.Live(false) in events)
            assertFalse(DictationEvent.Failed in events)
            microphone.record(2)
            microphone.sound(Sound.Silenced)
            runCurrent()
            assertTrue(microphone.on && DictationEvent.Interrupted in events)
            val clip = engine.finish().clips.single()
            assertEquals(Triple(2, "word1", false), Triple(clip.audio.size, clip.text, clip.complete))
        }
    }

    @Test
    fun `when the recognizer breaks off and there is no server, the recording ends`() = runTest {
        whisper = false
        speech.failure.complete(Unit)
        val engine = engine()
        engine.start()
        microphone.record(1)
        runCurrent()
        assertTrue(DictationEvent.Failed in events)
        engine.cancel()
        assertFalse(microphone.on)
    }

    @Test
    fun `without a recognizer the server alone gets it`() = runTest {
        speech.support = SpeechSupport(Recognizer.None)
        val engine = engine()
        engine.start()
        microphone.record(1)
        val recording = engine.finish()
        assertEquals(0, speech.sessions)
        assertEquals(listOf(""), recording.clips.map { it.text })
        whisper = false
        assertEquals(Notice.Unsupported, assertFailsWith<DictationException> { engine.start() }.notice)
        engine.cancel()
        assertEquals(1, microphone.opened)
    }

    @Test
    fun `a recognizer with its own microphone gives text and no clips`() = runTest {
        speech.sharesAudio = false
        val engine = engine()
        engine.start()
        runCurrent()
        assertEquals(listOf(DictationEvent.Live(true), DictationEvent.Level(0.3f), DictationEvent.Preview("spoken")), events)
        assertEquals(DictationRecording(emptyList(), "spoken words"), engine.finish())
        assertEquals(0, microphone.opened)
        speech.failure.complete(Unit)
        engine.start()
        runCurrent()
        assertTrue(DictationEvent.Failed in events)
        assertEquals(DictationRecording(emptyList(), "spoken", complete = false), engine.finish())
    }

    @Test
    fun `a cancelled recording doesn't disturb the next one`() = runTest {
        speech.ready = CompletableDeferred()
        val engine = engine()
        engine.start()
        microphone.record(1)
        runCurrent()
        engine.cancel()
        assertEquals(1, speech.stopped)
        assertFalse(microphone.on)
        speech.ready = null
        events.clear()
        engine.start()
        microphone.record(2)
        assertEquals("word2", engine.finish().text)
        assertTrue(events.none { it == DictationEvent.Live(false) })
    }

    @Test
    fun `the next draft waits for the microphone`() = runTest {
        speech.ready = CompletableDeferred()
        val first = engine()
        val second = engine()
        first.start()
        microphone.record(1)
        val finishing = async { first.finish() }
        val waiting = launch { second.start() }
        runCurrent()
        assertEquals(1, microphone.opened)
        waiting.cancel()
        runCurrent()
        second.cancel()
        speech.ready?.complete(Unit)
        assertEquals("word1", finishing.await().text)
        second.start()
        assertEquals(2, microphone.opened)
    }

    @Test
    fun `a refused microphone frees it for the next try`() = runTest {
        microphone.allowed = false
        val engine = engine()
        assertEquals(Notice.Denied, assertFailsWith<DictationException> { engine.start() }.notice)
        engine.cancel()
        microphone.allowed = true
        advanceTimeBy(1)
        engine.start()
        assertTrue(microphone.on)
    }
}
