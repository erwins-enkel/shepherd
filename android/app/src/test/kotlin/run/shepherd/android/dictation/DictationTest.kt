package run.shepherd.android.dictation

import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.TextFieldValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.dictation.Dictation.State
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** The cases of `DictationControllerTests.swift`, and what only this app does. */
@OptIn(ExperimentalCoroutinesApi::class)
class DictationTest {
    private val engine = FakeEngine()
    private var text = "Existing."
    private val field = WritingField({ text }) { text = it }

    private fun TestScope.dictation(
        finalize: suspend (DictationRecording, String) -> Finalization = { it, _ -> Finalization(it.text, it.complete) }
    ) = Dictation(engine, finalize, field, { "de-DE" }, backgroundScope, { currentTime })

    private fun TestScope.whisper(status: suspend () -> Boolean = { true }, transcribe: suspend (ByteArray) -> String?): WhisperFinalizer =
        WhisperFinalizer(WhisperStatus(status, backgroundScope)) { wav, language ->
            assertEquals("de", language)
            transcribe(wav.copyOfRange(ClipAudio.HEADER, wav.size))
        }

    /** A recording of one second that is running. */
    private fun TestScope.record(voice: Dictation, locked: Boolean = false) {
        voice.begin(locked)
        advanceTimeBy(1.seconds)
        runCurrent()
    }

    @Test
    fun `the final text is appended, and undo spares later typing`() = runTest {
        engine.hears("New task.")
        val voice = dictation()
        record(voice)
        engine.emit(DictationEvent.Preview("Preview"))
        assertEquals("Existing." to "Preview", text to voice.preview)
        voice.release()
        runCurrent()
        assertEquals("Existing. New task.", text)
        assertTrue(voice.canUndo)
        voice.undo()
        assertEquals("Existing.", text)
        record(voice)
        voice.finish()
        runCurrent()
        text += " Typed"
        voice.undo()
        assertEquals("Existing. New task. Typed", text)
    }

    @Test
    fun `the text goes in at the cursor and replaces a selection`() = runTest {
        text = "Fix the page now"
        field.edit(TextFieldValue(text, TextRange(8, 12)))
        engine.hears("login form")
        val voice = dictation()
        record(voice)
        voice.finish()
        runCurrent()
        assertEquals("Fix the login form now", text)
        assertEquals(TextRange(18), field.value.selection)
        voice.undo()
        assertEquals("Fix the page now" to TextRange(8, 12), text to field.value.selection)
    }

    @Test
    fun `text written while it is being recognized stays`() = runTest {
        engine.hears("New")
        engine.finishing = CompletableDeferred()
        val voice = dictation()
        record(voice)
        voice.finish()
        runCurrent()
        text = "Another draft"
        engine.finishing?.complete(Unit)
        runCurrent()
        assertEquals("Another draft New", text)
    }

    @Test
    fun `hands-free text is saved as it settles and doesn't double`() = runTest {
        engine.hears("First. Second.")
        val voice = dictation()
        record(voice, locked = true)
        engine.emit(DictationEvent.Checkpoint("First."))
        engine.emit(DictationEvent.Preview("First. Second."))
        assertEquals("Existing. First." to "First. Second.", text to voice.preview)
        engine.emit(DictationEvent.Checkpoint("First. Second."))
        voice.finish()
        runCurrent()
        assertEquals("Existing. First. Second.", text)
    }

    @Test
    fun `sliding cancels or locks, and letting go doesn't unlock`() = runTest {
        assertEquals(HoldGesture.Cancel, HoldGesture.of(-80f, -20f))
        assertEquals(HoldGesture.Lock, HoldGesture.of(-80f, -100f))
        val voice = dictation()
        record(voice)
        voice.drag(-90f, 0f)
        assertEquals(State.Cancelling, voice.state)
        voice.drag(0f, 0f)
        assertEquals(State.Recording, voice.state)
        voice.drag(0f, -60f)
        voice.release()
        voice.drag(-100f, 0f)
        assertEquals(State.Locked, voice.state)
        voice.cancel()
        runCurrent()
        assertEquals("Existing." to 1, text to engine.cancelled)
    }

    @Test
    fun `sliding while the microphone comes on counts`() = runTest {
        engine.starting = CompletableDeferred()
        val voice = dictation()
        voice.begin()
        runCurrent()
        voice.drag(0f, -70f)
        assertEquals(State.Arming, voice.state)
        engine.starting?.complete(Unit)
        runCurrent()
        assertEquals(State.Locked, voice.state)
    }

    @Test
    fun `a slip and letting go too early are thrown away`() = runTest {
        engine.hears("Discard")
        val voice = dictation()
        voice.begin()
        advanceTimeBy(200)
        voice.release()
        runCurrent()
        assertEquals(State.Idle to "Existing.", voice.state to text)
        engine.starting = CompletableDeferred()
        voice.begin()
        runCurrent()
        voice.release()
        runCurrent()
        assertEquals(State.Idle, voice.state)
        assertEquals("Existing." to 2, text to engine.cancelled)
    }

    @Test
    fun `the server's text replaces what was saved, and cancelling restores the draft without an upload`() = runTest {
        var uploads = 0
        val whisper = whisper { uploads++; "Whisper" }
        engine.hears("Phone", DictationClip(clip(1), "Phone"))
        val voice = dictation(whisper::finalize)
        record(voice, locked = true)
        engine.emit(DictationEvent.Checkpoint("Phone"))
        assertEquals("Existing. Phone", text)
        voice.finish()
        runCurrent()
        assertEquals("Existing. Whisper" to 1, text to uploads)
        record(voice, locked = true)
        engine.emit(DictationEvent.Checkpoint("Temporary"))
        assertEquals("Existing. Whisper Temporary", text)
        voice.cancel()
        runCurrent()
        assertEquals("Existing. Whisper" to 1, text to uploads)
        record(voice)
        voice.drag(-90f, 0f)
        voice.release()
        runCurrent()
        assertEquals("Existing. Whisper" to 1, text to uploads)
    }

    @Test
    fun `an interruption and the time limit keep the text`() = runTest {
        engine.hears("Safe")
        val voice = dictation()
        voice.begin(locked = true)
        advanceTimeBy(5.minutes + 1.seconds)
        runCurrent()
        assertEquals("Existing. Safe" to Notice.Limit, text to voice.notice)
        record(voice)
        engine.emit(DictationEvent.Interrupted)
        runCurrent()
        assertEquals("Existing. Safe Safe" to Notice.Interrupted, text to voice.notice)
        assertEquals(State.Idle, voice.state)
    }

    @Test
    fun `an early end by the phone says why`() = runTest {
        val voice = dictation()
        for ((event, notice) in listOf(DictationEvent.Interrupted to Notice.Interrupted, DictationEvent.Failed to Notice.Failed)) {
            voice.begin()
            advanceTimeBy(200)
            engine.emit(event)
            runCurrent()
            assertEquals(Triple(State.Idle, notice, "Existing."), Triple(voice.state, voice.notice, text))
        }
        assertEquals(2, engine.cancelled)
    }

    @Test
    fun `what is about to be discarded isn't kept by leaving, an interruption or the time limit`() = runTest {
        engine.hears("Discard")
        val voice = dictation()
        val ends =
            listOf(
                null to { voice.leave() },
                Notice.Interrupted to { engine.emit(DictationEvent.Interrupted) },
                null to { advanceTimeBy(5.minutes) },
            )
        for ((notice, end) in ends) {
            record(voice)
            voice.drag(-90f, 0f)
            end()
            runCurrent()
            assertEquals(Triple(State.Idle, notice, "Existing."), Triple(voice.state, voice.notice, text))
        }
    }

    @Test
    fun `a microphone that doesn't come on leaves the draft and can be tried again`() = runTest {
        val voice = dictation()
        for (problem in listOf(Notice.Denied, Notice.Unsupported, Notice.Failed)) {
            engine.startProblem = problem
            record(voice)
            assertEquals(Triple(State.Idle, problem, "Existing."), Triple(voice.state, voice.notice, text))
        }
        engine.startProblem = null
        record(voice)
        assertEquals(State.Recording to null, voice.state to voice.notice)
    }

    @Test
    fun `an engine that never finishes gives what was heard`() = runTest {
        engine.finishing = CompletableDeferred()
        val voice = dictation()
        record(voice)
        engine.emit(DictationEvent.Preview("Heard"))
        voice.finish()
        advanceTimeBy(26.seconds)
        assertEquals("Existing. Heard" to Notice.Incomplete, text to voice.notice)
        assertEquals(1, engine.cancelled)
    }

    @Test
    fun `a late answer of the server changes nothing`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val whisper = whisper { gate.await(); "Late" }
        engine.hears("Phone", DictationClip(clip(1), "Phone"))
        val voice = dictation(whisper::finalize)
        record(voice)
        voice.finish()
        advanceTimeBy(26.seconds)
        assertEquals("Existing. Phone" to State.Idle, text to voice.state)
        record(voice)
        voice.finish()
        runCurrent()
        voice.cancel()
        gate.complete(Unit)
        runCurrent()
        assertEquals("Existing. Phone", text)
    }

    @Test
    fun `the server is asked per clip, and the phone fills the gaps`() = runTest {
        val recording = DictationRecording(listOf(DictationClip(clip(1), "One"), DictationClip(clip(2), "Two")), "One Two")
        assertEquals(Finalization("Eins Two", true), whisper { if (it[0] == 2.toByte()) null else "Eins" }.finalize(recording, "de-DE"))
        val silent: suspend (ByteArray) -> String? = { error("must not upload") }
        assertEquals(Finalization("One Two", true), whisper({ false }, silent).finalize(recording, "de-DE"))
        val away: suspend () -> Boolean = { throw ServerProblemException(ServerProblem.Unreachable) }
        assertEquals(Finalization("One Two", true), whisper(away, silent).finalize(recording, "de-DE"))
        val hangs: suspend () -> Boolean = { delay(1.minutes); true }
        assertEquals(Finalization("One Two", true), whisper(hangs, silent).finalize(recording, "de-DE"))
        assertEquals(5_000, currentTime)
    }

    @Test
    fun `a clip nobody understood is reported and the others keep their order`() = runTest {
        val whisper = whisper {
            when (it[0].toInt()) {
                1 -> "First"
                2 -> { delay(1.minutes); "Late second" }
                else -> "Third"
            }
        }
        engine.hears("", *Array(3) { DictationClip(clip(it + 1), "") })
        val voice = dictation(whisper::finalize)
        record(voice)
        voice.finish()
        advanceTimeBy(26.seconds)
        assertEquals("Existing. First Third" to Notice.Incomplete, text to voice.notice)
        voice.undo()
        assertEquals("Existing.", text)
    }

    @Test
    fun `every upload has its own time`() = runTest {
        val whisper = whisper { delay(20.seconds); "Clip${it[0]}" }
        engine.hears("", *Array(3) { DictationClip(clip(it + 1), "") })
        val voice = dictation(whisper::finalize)
        record(voice)
        voice.finish()
        advanceTimeBy(61.seconds)
        assertEquals("Existing. Clip1 Clip2 Clip3" to null, text to voice.notice)
    }

    @Test
    fun `a text the recognizer broke off is kept but reported`() = runTest {
        val clips = listOf(DictationClip(clip(1), "Phone one"), DictationClip(clip(2), "Half", complete = false), DictationClip(clip(3), " "))
        val failing = whisper { if (it[0] == 3.toByte()) " \n" else null }
        assertEquals(Finalization("Phone one Half", false), failing.finalize(DictationRecording(clips, ""), "de-DE"))
        engine.hears("", DictationClip(clip(3), ""))
        val voice = dictation(failing::finalize)
        record(voice)
        voice.finish()
        runCurrent()
        assertEquals("Existing." to Notice.Incomplete, text to voice.notice)
        assertFalse(voice.canUndo)
    }

    @Test
    fun `a tap starts hands-free and the next one ends it`() = runTest {
        engine.hears("Tapped")
        val voice = dictation()
        voice.toggle()
        advanceTimeBy(1.seconds)
        assertEquals(State.Locked, voice.state)
        voice.toggle()
        runCurrent()
        assertEquals("Existing. Tapped" to State.Idle, text to voice.state)
    }

    @Test
    fun `undo ends after five seconds`() = runTest {
        engine.hears("New")
        val voice = dictation()
        record(voice)
        voice.finish()
        advanceTimeBy(6.seconds)
        assertFalse(voice.canUndo)
        voice.undo()
        assertEquals("Existing. New", text)
    }

    @Test
    fun `leaving saves the phone's text at once and the server's when it comes`() = runTest {
        val gate = CompletableDeferred<Unit>()
        val whisper = whisper { gate.await(); "Whisper" }
        engine.hears("Heard all", DictationClip(clip(1), "Heard all"))
        val voice = dictation(whisper::finalize)
        record(voice)
        engine.emit(DictationEvent.Preview("Heard"))
        voice.leave()
        assertEquals("Existing. Heard", text)
        runCurrent()
        assertEquals("Existing. Heard all", text)
        gate.complete(Unit)
        runCurrent()
        assertEquals("Existing. Whisper", text)
        voice.undo()
        assertEquals("Existing.", text)
    }

    @Test
    fun `leaving before the microphone is on records nothing`() = runTest {
        engine.starting = CompletableDeferred()
        val voice = dictation()
        voice.begin()
        runCurrent()
        voice.leave()
        engine.starting?.complete(Unit)
        advanceTimeBy(1.seconds)
        assertEquals(State.Idle to 1, voice.state to engine.cancelled)
        assertNull(voice.notice)
    }
}
