package run.shepherd.android.dictation

/** Why there is no text, or not all of it. */
enum class Notice {
    /** The microphone isn't allowed. */
    Denied,
    /** Neither the phone nor the server can recognize this language. */
    Unsupported,
    Failed,
    /** Some of the recording has no text. */
    Incomplete,
    /** Something else took the microphone. */
    Interrupted,
    /** The longest recording is reached. */
    Limit,
}

/** [notice] is null when the screen already asks for something. */
class DictationException(val notice: Notice?) : Exception(notice.toString())

sealed interface DictationEvent {
    /** Between 0 and 1. */
    data class Level(val value: Float) : DictationEvent

    /** Everything heard so far. */
    data class Preview(val text: String) : DictationEvent

    /** Everything heard so far that won't change any more. */
    data class Checkpoint(val text: String) : DictationEvent

    /** Whether [Preview]s are to be expected. */
    data class Live(val on: Boolean) : DictationEvent

    data object Interrupted : DictationEvent

    data object Failed : DictationEvent
}

/** [text] is the phone's; not [complete] when its recognizer broke off. */
data class DictationClip(val audio: ClipAudio, val text: String, val complete: Boolean = true)

/** Without [clips] there is only the phone's [text]. */
data class DictationRecording(val clips: List<DictationClip>, val text: String, val complete: Boolean = true)

/** Records one dictation after the other. Used from the main thread. */
interface DictationEngine {
    /** Returns once the microphone is on. @throws DictationException */
    suspend fun start(language: String, onEvent: (DictationEvent) -> Unit)

    /** Turns the microphone off and returns what was recorded. */
    suspend fun finish(): DictationRecording

    /** Throws the recording away. Returns once the microphone is free. */
    suspend fun cancel()
}

/** What a finger on the microphone means, by how far it moved in dp. */
enum class HoldGesture {
    Record,
    Cancel,
    Lock;

    companion object {
        fun of(x: Float, y: Float): HoldGesture =
            when {
                x <= -80 && -x >= -y -> Cancel
                y <= -60 -> Lock
                else -> Record
            }
    }
}

/** Joins what was heard one after the other. */
internal fun joined(vararg parts: String): String = joined(parts.asList())

internal fun joined(parts: List<String>): String = parts.map { it.trim() }.filter { it.isNotEmpty() }.joinToString(" ")
