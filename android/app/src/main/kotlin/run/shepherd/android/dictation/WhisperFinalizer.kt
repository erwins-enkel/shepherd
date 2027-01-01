package run.shepherd.android.dictation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import run.shepherd.android.server.ServerProblemException

/** Whether the server can transcribe. [read] throws while it can't be reached. */
class WhisperStatus(
    private val read: suspend () -> Boolean,
    private val scope: CoroutineScope,
    private val patience: Duration = 5.seconds,
) {
    /** The last clear answer. */
    var known by mutableStateOf<Boolean?>(null)
        private set

    private var asking: Job? = null

    fun refresh() {
        if (asking?.isActive == true) return
        asking =
            scope.launch {
                try {
                    known = read()
                } catch (_: ServerProblemException) {
                    // Says nothing about the plugin; what was known stays.
                }
            }
    }

    /** Asks once more if there is no clear answer yet. Null when the server stays silent. */
    suspend fun resolve(): Boolean? {
        if (known == null)
            withTimeoutOrNull(patience) {
                asking?.join()
                if (known == null) {
                    refresh()
                    asking?.join()
                }
            }
        return known
    }
}

/** [complete]: every part of the recording has its text. */
data class Finalization(val text: String, val complete: Boolean)

/** The server's text for every clip, and the phone's where the server has none. */
class WhisperFinalizer(
    private val status: WhisperStatus,
    private val limit: Duration = 25.seconds,
    /** Takes a WAV and `de` or `en`. */
    private val transcribe: suspend (ByteArray, String) -> String?,
) {
    suspend fun finalize(recording: DictationRecording, language: String): Finalization {
        if (recording.clips.isEmpty()) return Finalization(recording.text, recording.complete)
        val available = status.resolve() == true
        var complete = true
        val texts =
            recording.clips.map { clip ->
                val server =
                    if (available) withTimeoutOrNull(limit) { transcribe(clip.audio.wav(), language.substringBefore('-')) } else null
                if (server.isNullOrBlank() && (clip.text.isBlank() || !clip.complete)) complete = false
                server?.ifBlank { null } ?: clip.text
            }
        return Finalization(joined(texts), complete)
    }
}
