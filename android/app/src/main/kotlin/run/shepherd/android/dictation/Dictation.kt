package run.shepherd.android.dictation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Dictating into one draft (`DictationController.swift`). It only ever changes the text, and it outlives the
 * screen, so a text that is still being made lands in its draft. Everything happens on the main thread.
 */
class Dictation(
    private val engine: DictationEngine,
    private val finalize: suspend (DictationRecording, String) -> Finalization,
    val field: WritingField,
    /** The language to recognize, such as `de-DE`. */
    private val language: () -> String,
    private val scope: CoroutineScope,
    /** Milliseconds. */
    private val now: () -> Long,
    /** For the engine to hand over the recording. */
    private val patience: Duration = 25.seconds,
) {
    enum class State {
        Idle,
        /** The microphone is being turned on. */
        Arming,
        /** While the button is held. */
        Recording,
        /** Hands-free. */
        Locked,
        /** Letting go now throws it away. */
        Cancelling,
        /** The microphone is off and the text is being made. */
        Finalizing,
    }

    var state by mutableStateOf(State.Idle)
        private set

    /** What the phone heard so far. */
    var preview by mutableStateOf("")
        private set

    /** Whether the phone writes along. */
    var live by mutableStateOf(false)
        private set

    var level by mutableStateOf(0f)
        private set

    var elapsed by mutableStateOf(Duration.ZERO)
        private set

    var notice by mutableStateOf<Notice?>(null)
        private set

    var canUndo by mutableStateOf(false)
        private set

    val active: Boolean
        get() = state != State.Idle

    val capturing: Boolean
        get() = state == State.Recording || state == State.Locked || state == State.Cancelling

    private var original = field.value
    private var applied = original
    /** Tells a recording from the ones before it. */
    private var generation = 0
    private var startedAt = 0L
    private var gesture = HoldGesture.Record
    private var leaving = false
    private var work: Job? = null
    private var ending: Job? = null
    private var undoing: Job? = null

    /** [locked]: hands-free from the start. */
    fun begin(locked: Boolean = false) {
        if (active) return
        undoing?.cancel()
        val mine = ++generation
        original = field.value
        applied = original
        preview = ""
        live = false
        level = 0f
        elapsed = Duration.ZERO
        notice = null
        canUndo = false
        gesture = HoldGesture.Record
        leaving = false
        state = State.Arming
        work =
            scope.launch {
                ending?.join()
                try {
                    engine.start(language()) { if (generation == mine) receive(it) }
                } catch (e: DictationException) {
                    engine.cancel()
                    notice = e.notice
                    state = State.Idle
                    return@launch
                }
                startedAt = now()
                state = if (locked) State.Locked else State.Recording
                apply(gesture)
                while (true) {
                    delay(100.milliseconds)
                    tick()
                }
            }
    }

    private fun tick() {
        elapsed = (now() - startedAt).milliseconds
        if (elapsed >= MAXIMUM) {
            // It says that the text was kept.
            if (state != State.Cancelling) notice = Notice.Limit
            finish()
        }
    }

    /** How far the finger is from where it went down, in dp. */
    fun drag(x: Float, y: Float) {
        gesture = HoldGesture.of(x, y)
        apply(gesture)
    }

    private fun apply(gesture: HoldGesture) {
        if (state != State.Recording && state != State.Cancelling) return
        state =
            when (gesture) {
                HoldGesture.Record -> State.Recording
                HoldGesture.Cancel -> State.Cancelling
                HoldGesture.Lock -> State.Locked
            }
    }

    /** The finger is gone. */
    fun release() {
        when (state) {
            State.Arming,
            State.Cancelling -> cancel()
            State.Recording -> finish()
            else -> Unit
        }
    }

    /** One tap starts hands-free, the next one ends it. */
    fun toggle() = if (capturing) finish() else begin(locked = true)

    private fun receive(event: DictationEvent) {
        when (event) {
            is DictationEvent.Level -> if (capturing) level = event.value.coerceIn(0f, 1f)
            is DictationEvent.Preview -> preview = event.text
            is DictationEvent.Checkpoint -> {
                preview = event.text
                // A long recording doesn't get lost with the app.
                if (state == State.Locked) keep(event.text)
            }
            is DictationEvent.Live -> live = event.on
            DictationEvent.Interrupted -> stop(Notice.Interrupted)
            DictationEvent.Failed -> stop(Notice.Failed)
        }
    }

    private fun stop(reason: Notice) {
        if (!capturing) return
        notice = reason
        finish()
    }

    /** Writes [text] into the draft until something better replaces it. */
    private fun keep(text: String) {
        if (text.isBlank() || field.value.text != applied.text) return
        applied = original.insert(text)
        field.edit(applied)
    }

    /** Ends the recording and takes over its text. */
    fun finish() {
        if (!capturing) return
        elapsed = (now() - startedAt).milliseconds
        if (elapsed < MINIMUM || state == State.Cancelling) return discard()
        state = State.Finalizing
        level = 0f
        val spoken = language()
        work?.cancel()
        work =
            scope.launch {
                val recording = withTimeoutOrNull(patience) { engine.finish() }
                if (recording == null) {
                    engine.cancel()
                    return@launch complete(Finalization(preview, false))
                }
                if (recording.text.isNotBlank()) preview = recording.text
                if (leaving) keep(preview)
                complete(finalize(recording, spoken))
            }
    }

    private fun complete(result: Finalization) {
        generation++
        if (!result.complete) notice = notice ?: Notice.Incomplete
        if (result.text.isBlank()) {
            notice = notice ?: Notice.Failed
        } else {
            // Written meanwhile: that stays, and the text goes where the cursor is now.
            if (field.value.text != applied.text) original = field.value
            applied = original.insert(result.text)
            field.edit(applied)
            canUndo = true
            undoing =
                scope.launch {
                    delay(UNDO)
                    canUndo = false
                }
        }
        preview = ""
        state = State.Idle
    }

    /** The draft is as it was before. */
    fun cancel() {
        if (!active) return
        discard()
        notice = null
    }

    /** Leaves the notice, which may say why. */
    private fun discard() {
        generation++
        work?.cancel()
        if (field.value.text == applied.text && applied.text != original.text) field.edit(original)
        ending = scope.launch { engine.cancel() }
        preview = ""
        level = 0f
        state = State.Idle
    }

    /** The app or the screen goes away: the recording ends, and what was heard is saved right now. */
    fun leave() {
        if (state == State.Arming) return cancel()
        leaving = true
        finish()
        if (state == State.Finalizing) keep(preview)
    }

    fun undo() {
        if (canUndo && field.value.text == applied.text) field.edit(original)
        canUndo = false
    }

    private companion object {
        /** Anything shorter was a slip. */
        val MINIMUM = 400.milliseconds
        val MAXIMUM = 5.minutes
        val UNDO = 5.seconds
    }
}
