package run.shepherd.android.dictation

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.dictation.Dictation.State

@OptIn(ExperimentalCoroutinesApi::class)
class HoldTest {
    private var text = ""
    private val engine = FakeEngine().apply { hears("Held") }

    private fun TestScope.dictation() =
        Dictation(engine, { it, _ -> Finalization(it.text, true) }, WritingField({ text }) { text = it }, { "en-US" }, backgroundScope, { currentTime })

    @Test
    fun `holding records until the finger goes`() = runTest {
        val voice = dictation()
        val hold = Hold(voice, backgroundScope)
        hold.down()
        advanceTimeBy(200)
        assertEquals(State.Idle, voice.state)
        advanceTimeBy(1000)
        assertEquals(State.Recording, voice.state)
        hold.up()
        runCurrent()
        assertEquals("Held", text)
    }

    @Test
    fun `a tap toggles`() = runTest {
        val voice = dictation()
        val hold = Hold(voice, backgroundScope)
        hold.down()
        hold.up()
        advanceTimeBy(1000)
        assertEquals(State.Locked, voice.state)
        hold.down()
        advanceTimeBy(1000)
        assertEquals(State.Locked, voice.state, "ends when the finger goes up")
        hold.up()
        runCurrent()
        assertEquals("Held" to State.Idle, text to voice.state)
    }

    @Test
    fun `moving before the recording starts counts`() = runTest {
        val voice = dictation()
        val hold = Hold(voice, backgroundScope)
        hold.down()
        hold.move(-100f, 0f)
        advanceTimeBy(1000)
        assertEquals(State.Cancelling, voice.state)
        hold.up()
        runCurrent()
        assertEquals("" to State.Idle, text to voice.state)
    }

    @Test
    fun `a gesture the system takes away keeps what was said`() = runTest {
        val voice = dictation()
        val hold = Hold(voice, backgroundScope)
        hold.down()
        hold.cancel()
        advanceTimeBy(1000)
        assertEquals(State.Idle, voice.state)
        hold.down()
        advanceTimeBy(1000)
        hold.cancel()
        runCurrent()
        assertEquals("Held", text)
    }
}
