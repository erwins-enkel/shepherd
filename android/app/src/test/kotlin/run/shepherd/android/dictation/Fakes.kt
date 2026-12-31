package run.shepherd.android.dictation

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.consumeAsFlow

/** A clip that is over. */
fun clip(vararg bytes: Int) =
    ClipAudio().apply {
        append(ByteArray(bytes.size) { bytes[it].toByte() })
        close()
    }

class FakeEngine : DictationEngine {
    var recording = DictationRecording(emptyList(), "")
    var startProblem: Notice? = null
    var starting: CompletableDeferred<Unit>? = null
    var finishing: CompletableDeferred<Unit>? = null
    var cancelled = 0
    var emit: (DictationEvent) -> Unit = {}

    fun hears(text: String, vararg clips: DictationClip) {
        recording = DictationRecording(clips.asList(), text)
    }

    override suspend fun start(language: String, onEvent: (DictationEvent) -> Unit) {
        starting?.await()
        startProblem?.let { throw DictationException(it) }
        emit = onEvent
    }

    override suspend fun finish(): DictationRecording {
        finishing?.await()
        return recording
    }

    override suspend fun cancel() {
        cancelled++
    }
}

class FakeMicrophone : Microphone {
    private var sounds = Channel<Sound>(Channel.UNLIMITED)
    var on = false
    var allowed = true
    var opened = 0

    override suspend fun open(scope: CoroutineScope): Recording {
        if (!allowed) throw DictationException(Notice.Denied)
        val mine = Channel<Sound>(Channel.UNLIMITED)
        sounds = mine
        on = true
        opened++
        return object : Recording {
            override val sounds = mine.consumeAsFlow()

            override suspend fun close() {
                on = false
                mine.close()
            }
        }
    }

    fun record(vararg bytes: Int) = sound(Sound.Audio(ByteArray(bytes.size) { bytes[it].toByte() }, 0.5f))

    fun sound(sound: Sound) {
        sounds.trySend(sound)
    }
}

/** Hears one word per clip: the first byte of it. */
class FakeSpeech : PhoneSpeech {
    override var sharesAudio = true
    var support = SpeechSupport(Recognizer.OnDevice)
    /** Holds the recognizer back until it completes. */
    var ready: CompletableDeferred<Unit>? = null
    /** Breaks off when it completes. */
    var failure = CompletableDeferred<Unit>()
    var sessions = 0
    var stopped = 0
    val downloads = mutableListOf<String>()
    var checks = 0

    /** Holds the support check back until it completes. */
    var checking: CompletableDeferred<Unit>? = null

    override suspend fun support(language: String): SpeechSupport {
        checks++
        checking?.await()
        return support
    }

    override suspend fun transcribe(clip: ClipAudio, language: String, recognizer: Recognizer, heard: (String, Boolean) -> Unit): String {
        sessions++
        try {
            ready?.await()
            var index = 0
            var first = ""
            while (true) {
                val part = clip.part(index++) ?: break
                if (index == 1) {
                    first = "word${part[0]}"
                    heard(first, false)
                }
                if (failure.isCompleted) throw SpeechException("broke off")
            }
            heard(first, true)
            return first
        } finally {
            stopped++
        }
    }

    override suspend fun listen(language: String, recognizer: Recognizer, stop: Job, level: (Float) -> Unit, heard: (String, Boolean) -> Unit): String {
        level(0.3f)
        heard("spoken", false)
        if (failure.isCompleted) throw SpeechException("broke off")
        stop.join()
        return "spoken words"
    }

    override fun download(language: String) {
        downloads += language
    }
}

class MemoryChoices(override var language: String = "en-US") : VoiceChoices {
    override var agreed = emptySet<Disclosure>()
    override var serverOnly = false
}

fun fakeVoice() = VoicePhone(FakeMicrophone(), FakeSpeech(), MemoryChoices())
