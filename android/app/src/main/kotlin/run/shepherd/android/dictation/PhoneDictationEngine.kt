package run.shepherd.android.dictation

import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/** Who records and who writes. */
enum class Route {
    /** The app records. The phone writes along, the server's text wins. */
    Shared,
    /** The app records for the server alone. */
    ServerOnly,
    /** The phone's recognizer records, and nothing reaches the server. */
    PhoneOnly,
    None;

    companion object {
        /** [whisper] is null while the server hasn't answered. */
        fun of(recognizer: Recognizer, sharesAudio: Boolean, whisper: Boolean?): Route =
            when {
                recognizer == Recognizer.None -> if (whisper == false) None else ServerOnly
                sharesAudio -> Shared
                whisper == true -> ServerOnly
                else -> PhoneOnly
            }
    }
}

/** Records with this phone (`IOSDictationEngine.swift`). One recording feeds the phone's recognizer and the server. */
class PhoneDictationEngine(
    private val microphone: Microphone,
    private val speech: PhoneSpeech,
    /** Asked once the microphone is this recording's. @throws DictationException */
    private val recognizer: () -> Recognizer,
    private val whisper: () -> Boolean?,
    /** Shared by all drafts and the support check: there is one microphone and one recognizer. */
    private val lock: Mutex,
    private val scope: CoroutineScope,
    /** For the recognizer to finish the last words. */
    private val patience: Duration = 8.seconds,
) : DictationEngine {
    private var run: Run? = null

    override suspend fun start(language: String, onEvent: (DictationEvent) -> Unit) {
        val next = Run(language, onEvent)
        lock.lock(next)
        run = next
        next.start()
    }

    override suspend fun finish(): DictationRecording {
        val current = checkNotNull(run)
        val recording = current.finish()
        end(current)
        return recording
    }

    override suspend fun cancel() {
        val current = run ?: return
        withContext(NonCancellable) { current.cancel() }
        end(current)
    }

    private fun end(done: Run) {
        run = null
        lock.unlock(done)
    }

    private inner class Run(private val language: String, private val emit: (DictationEvent) -> Unit) {
        private val clips = mutableListOf<ClipAudio>()
        private val texts = mutableListOf<String>()
        /** The clips the recognizer got through. */
        private var recognized = 0
        private val waiting = Channel<ClipAudio>(Channel.UNLIMITED)
        private val stop = CompletableDeferred<Unit>()
        private var recording: Recording? = null
        private var capture: Job? = null
        private var writer: Job? = null

        suspend fun start() {
            val recognizer = recognizer()
            val route = Route.of(recognizer, speech.sharesAudio, whisper())
            when (route) {
                Route.None -> throw DictationException(Notice.Unsupported)
                Route.PhoneOnly -> texts += ""
                Route.Shared,
                Route.ServerOnly -> {
                    val opened = microphone.open(scope)
                    recording = opened
                    capture = scope.launch { opened.sounds.collect(::take) }
                }
            }
            if (route == Route.ServerOnly) return
            emit(DictationEvent.Live(true))
            writer =
                scope.launch {
                    try {
                        if (route == Route.PhoneOnly) {
                            texts[0] = speech.listen(language, recognizer, stop, { emit(DictationEvent.Level(it)) }) { text, final -> heard(0, text, final) }
                            recognized = 1
                        } else
                            for (clip in waiting) {
                                val index = recognized
                                texts[index] = speech.transcribe(clip, language, recognizer) { text, final -> heard(index, text, final) }
                                recognized++
                            }
                    } catch (_: SpeechException) {
                        emit(DictationEvent.Live(false))
                        // The server may still understand the recording.
                        if (route == Route.PhoneOnly || whisper() == false) emit(DictationEvent.Failed)
                    }
                }
        }

        private fun heard(index: Int, text: String, final: Boolean) {
            texts[index] = text
            val all = joined(texts)
            emit(if (final) DictationEvent.Checkpoint(all) else DictationEvent.Preview(all))
        }

        private fun take(sound: Sound) {
            when (sound) {
                Sound.Silenced -> emit(DictationEvent.Interrupted)
                is Sound.Audio -> {
                    emit(DictationEvent.Level(sound.level))
                    val open = clips.lastOrNull()?.takeIf { it.hasRoomFor(sound.pcm) } ?: next()
                    open.append(sound.pcm)
                }
            }
        }

        private fun next(): ClipAudio {
            clips.lastOrNull()?.close()
            return ClipAudio().also {
                clips += it
                texts += ""
                waiting.trySend(it)
            }
        }

        suspend fun finish(): DictationRecording {
            recording?.close()
            capture?.join()
            clips.lastOrNull()?.close()
            waiting.close()
            stop.complete(Unit)
            // A recognizer that hangs doesn't cost the recording.
            withTimeoutOrNull(patience) { writer?.join() } ?: writer?.cancelAndJoin()
            return DictationRecording(
                clips.mapIndexed { index, clip -> DictationClip(clip, texts[index], complete = index < recognized) },
                joined(texts),
                complete = recognized == texts.size,
            )
        }

        suspend fun cancel() {
            writer?.cancelAndJoin()
            recording?.close()
            capture?.cancelAndJoin()
        }
    }
}
