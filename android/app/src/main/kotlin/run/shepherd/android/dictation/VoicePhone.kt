package run.shepherd.android.dictation

import android.content.SharedPreferences
import androidx.core.content.edit
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow

sealed interface Sound {
    /** 16 kHz mono PCM16; [level] is between 0 and 1. */
    class Audio(val pcm: ByteArray, val level: Float) : Sound

    /** Something else took the microphone. */
    data object Silenced : Sound
}

interface Recording {
    /** Ends after [close], once everything recorded was delivered. */
    val sounds: Flow<Sound>

    /** Returns once the microphone is free. */
    suspend fun close()
}

fun interface Microphone {
    /** Records until closed, or until [scope] ends. @throws DictationException */
    suspend fun open(scope: CoroutineScope): Recording
}

/** What can recognize speech on this phone. */
enum class Recognizer {
    None,
    /** Nothing leaves the phone. */
    OnDevice,
    /** Android's speech service, which may use its own servers. */
    Online,
}

/** [downloadable]: the phone could do it by itself after a download. */
data class SpeechSupport(val recognizer: Recognizer, val downloadable: Boolean = false)

/** The phone's recognizer broke off. */
class SpeechException(reason: String) : Exception(reason)

/** Android's speech recognition. Used from the main thread. */
interface PhoneSpeech {
    /** Whether the recognizer takes the app's recording. If not, it has to use the microphone itself. */
    val sharesAudio: Boolean

    suspend fun support(language: String): SpeechSupport

    /**
     * Returns the text of [clip] once it is closed. [heard] gets everything recognized in it so far, and whether
     * that is final. @throws SpeechException
     */
    suspend fun transcribe(clip: ClipAudio, language: String, recognizer: Recognizer, heard: (String, Boolean) -> Unit): String

    /** The same from the recognizer's own microphone, until [stop] completes. @throws SpeechException */
    suspend fun listen(language: String, recognizer: Recognizer, stop: Job, level: (Float) -> Unit, heard: (String, Boolean) -> Unit): String

    /** Lets Android offer the download for [language]. */
    fun download(language: String)
}

/** Who gets the recording. The operator is told before the first one. */
enum class Disclosure {
    OnDevice,
    Online,
    ServerOnly,
}

interface VoiceChoices {
    /** `de-DE` or `en-US`. */
    var language: String

    /** What the operator agreed to. */
    var agreed: Set<Disclosure>

    /** The operator doesn't want Android's speech service while the server can do it. */
    var serverOnly: Boolean
}

class SavedVoiceChoices(private val preferences: SharedPreferences, private val default: () -> String) : VoiceChoices {
    override var language: String
        get() = preferences.getString("language", null) ?: default()
        set(value) = preferences.edit { putString("language", value) }

    override var agreed: Set<Disclosure>
        get() = preferences.getStringSet("agreed", null).orEmpty().mapNotNull { name -> Disclosure.entries.find { it.name == name } }.toSet()
        set(value) = preferences.edit { putStringSet("agreed", value.map { it.name }.toSet()) }

    override var serverOnly: Boolean
        get() = preferences.getBoolean("serverOnly", false)
        set(value) = preferences.edit { putBoolean("serverOnly", value) }
}

/** What dictation needs from the phone. */
class VoicePhone(val microphone: Microphone, val speech: PhoneSpeech, val choices: VoiceChoices)
