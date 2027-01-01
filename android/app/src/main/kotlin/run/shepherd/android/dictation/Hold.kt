package run.shepherd.android.dictation

import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** One finger on the microphone (`IOSDictationHold.swift`). Holding records, a tap toggles. */
class Hold(private val voice: Dictation, private val scope: CoroutineScope) {
    private var starting: Job? = null
    private var x = 0f
    private var y = 0f

    fun down() {
        x = 0f
        y = 0f
        starting =
            // Ends when the finger goes up.
            if (voice.state == Dictation.State.Locked) null
            else
                scope.launch {
                    delay(DELAY)
                    voice.begin()
                    voice.drag(x, y)
                }
    }

    /** In dp, from where it went down. */
    fun move(x: Float, y: Float) {
        this.x = x
        this.y = y
        if (starting?.isCompleted == true) voice.drag(x, y)
    }

    fun up() {
        val held = starting?.isCompleted == true
        starting?.cancel()
        if (held) voice.release() else voice.toggle()
    }

    /** The system took the gesture away. What was said stays. */
    fun cancel() {
        val held = starting?.isCompleted == true
        starting?.cancel()
        if (held) voice.release()
    }

    private companion object {
        val DELAY = 250.milliseconds
    }
}
