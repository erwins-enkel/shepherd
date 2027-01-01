package run.shepherd.android.dictation

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import run.shepherd.android.server.VoiceApi

/** Dictation with one server: a [Dictation] per draft, and what they share. Used from the main thread. */
class Dictations(
    private val phone: VoicePhone,
    available: suspend () -> Boolean,
    transcribe: suspend (ByteArray, String) -> String?,
    private val scope: CoroutineScope,
    private val now: () -> Long,
) {
    constructor(phone: VoicePhone, api: VoiceApi, scope: CoroutineScope) :
        this(phone, api::available, api::transcribe, scope, System::currentTimeMillis)

    private val whisper = WhisperStatus(available, scope)
    private val finalizer = WhisperFinalizer(whisper, transcribe = transcribe)
    private val lock = Mutex()
    private val drafts = mutableMapOf<String, Dictation>()
    private var checking: Job? = null

    /** Null until the phone said what it can do. */
    var support by mutableStateOf<SpeechSupport?>(null)
        private set

    var language by mutableStateOf(phone.choices.language)
        private set

    private var agreed by mutableStateOf(phone.choices.agreed)
    private var serverOnly by mutableStateOf(phone.choices.serverOnly)

    /** The server can do it alone. */
    val serverCan: Boolean
        get() = whisper.known == true

    private val recognizer: Recognizer
        get() = support?.recognizer?.takeUnless { declined } ?: Recognizer.None

    /** Counts only while the server may be able to do it. */
    private val declined: Boolean
        get() = support?.recognizer == Recognizer.Online && serverOnly && whisper.known != false

    /** What the operator must agree to before the first recording; null when there is nothing left to say. */
    val disclosure: Disclosure?
        get() =
            when (support?.recognizer) {
                null -> null
                Recognizer.OnDevice -> Disclosure.OnDevice
                Recognizer.Online -> Disclosure.Online.takeUnless { declined }
                // Without a recognizer and without the server there will be no recording.
                Recognizer.None -> Disclosure.ServerOnly.takeUnless { whisper.known == false }
            }?.takeUnless { it in agreed }

    /** The disclosure on the screen. */
    var asking by mutableStateOf<Disclosure?>(null)

    /** Which of the microphones on the screen it is for: the last one that was pressed. */
    var asker by mutableStateOf<Dictation?>(null)

    /** The check a recording waited for may have found another recognizer than the operator agreed to. */
    private fun agreedRecognizer(): Recognizer {
        asking = disclosure
        if (asking != null) throw DictationException(null)
        return recognizer
    }

    fun of(draft: String, read: () -> String, write: (String) -> Unit): Dictation = drafts.getOrPut(draft) { detached(read, write) }

    /** For a text that ends with its screen. Each call makes a new one. */
    fun detached(read: () -> String, write: (String) -> Unit) = detached(WritingField(read, write))

    fun detached(field: WritingField) =
        Dictation(
            engine = PhoneDictationEngine(phone.microphone, phone.speech, ::agreedRecognizer, { whisper.known }, lock, scope),
            finalize = finalizer::finalize,
            field = field,
            language = { language },
            scope = scope,
            now = now,
        )

    /** Finds out again what phone and server can do. */
    fun prepare() {
        whisper.refresh()
        checking?.cancel()
        // The check ends with tearing a recognizer down, which can take one along that writes. So they take turns.
        checking = scope.launch { lock.withLock { support = phone.speech.support(language) } }
    }

    fun speak(language: String) {
        if (language == this.language) return
        this.language = language
        phone.choices.language = language
        support = null
        prepare()
    }

    fun agree(disclosure: Disclosure) {
        agreed = agreed + disclosure
        phone.choices.agreed = agreed
        if (disclosure == Disclosure.Online) decline(false)
    }

    /** Leaves Android's speech service out while the server can do it. */
    fun useServerOnly() = decline(true)

    private fun decline(online: Boolean) {
        serverOnly = online
        phone.choices.serverOnly = online
    }

    fun download() = phone.speech.download(language)
}
