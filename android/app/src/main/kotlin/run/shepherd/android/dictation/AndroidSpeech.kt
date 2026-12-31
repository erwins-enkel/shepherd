package run.shepherd.android.dictation

import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.speech.RecognitionListener
import android.speech.RecognitionSupport
import android.speech.RecognitionSupportCallback
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat
import java.io.FileInputStream
import java.io.IOException
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

/** Android's `SpeechRecognizer`: the one on the device if it knows the language, otherwise the phone's speech service. */
class AndroidSpeech(private val context: Context) : PhoneSpeech {
    /** Android 13 brought it. Some recognizers ignore it, which only shows once one was tried. */
    override var sharesAudio = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
        private set

    private var downloader: SpeechRecognizer? = null

    override suspend fun support(language: String): SpeechSupport {
        var downloadable = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
            val support = onDevice(language)
            fun List<String>?.knows() = orEmpty().any { it.equals(language, ignoreCase = true) }
            if (support?.installedOnDeviceLanguages.knows()) return SpeechSupport(Recognizer.OnDevice)
            downloadable = support?.supportedOnDeviceLanguages.knows() || support?.pendingOnDeviceLanguages.knows()
        }
        return SpeechSupport(if (SpeechRecognizer.isRecognitionAvailable(context)) Recognizer.Online else Recognizer.None, downloadable)
    }

    /** Null when the recognizer doesn't say. */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private suspend fun onDevice(language: String): RecognitionSupport? {
        val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        val answer = CompletableDeferred<RecognitionSupport?>()
        try {
            recognizer.checkRecognitionSupport(
                request(language),
                ContextCompat.getMainExecutor(context),
                object : RecognitionSupportCallback {
                    override fun onSupportResult(support: RecognitionSupport) {
                        answer.complete(support)
                    }

                    override fun onError(error: Int) {
                        answer.complete(null)
                    }
                },
            )
            return withTimeoutOrNull(2.seconds) { answer.await() }
        } finally {
            recognizer.destroy()
        }
    }

    override fun download(language: String) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        downloader?.destroy()
        downloader = SpeechRecognizer.createOnDeviceSpeechRecognizer(context).also { it.triggerModelDownload(request(language)) }
    }

    private fun request(language: String) =
        Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            .apply {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                    putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
            }

    private fun create(recognizer: Recognizer): SpeechRecognizer =
        if (recognizer == Recognizer.OnDevice && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
        else SpeechRecognizer.createSpeechRecognizer(context)

    override suspend fun transcribe(clip: ClipAudio, language: String, recognizer: Recognizer, heard: (String, Boolean) -> Unit): String {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) throw SpeechException("needs Android 13")
        return transcribePiped(clip, language, recognizer, heard)
    }

    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private suspend fun transcribePiped(clip: ClipAudio, language: String, recognizer: Recognizer, heard: (String, Boolean) -> Unit): String {
        val (source, sink) = ParcelFileDescriptor.createPipe()
        try {
            return coroutineScope {
                val feeding = launch { sink.use { feed(clip, it) } }
                val intent =
                    request(language)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, source)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
                        .putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, ClipAudio.SAMPLE_RATE)
                        .putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
                // What a session leaves in the pipe, the next one reads.
                Transcript(recognizer, intent, heard).record { feeding.isCompleted && source.isEmpty() }
            }
        } finally {
            source.close()
        }
    }

    /** Writes the clip as it grows. Nobody reading means that the recognizer ignores the pipe and listens for itself. */
    @RequiresApi(Build.VERSION_CODES.TIRAMISU)
    private suspend fun feed(clip: ClipAudio, sink: ParcelFileDescriptor) {
        // The main thread must never wait for the recognizer.
        Os.fcntlInt(sink.fileDescriptor, OsConstants.F_SETFL, OsConstants.O_NONBLOCK)
        var index = 0
        while (true) {
            val part = clip.part(index++) ?: return
            var written = 0
            var progress = TimeSource.Monotonic.markNow()
            while (written < part.size) {
                try {
                    written += Os.write(sink.fileDescriptor, part, written, part.size - written)
                    progress = TimeSource.Monotonic.markNow()
                } catch (e: ErrnoException) {
                    if (e.errno != OsConstants.EAGAIN) throw SpeechException("pipe: ${e.errno}")
                    if (progress.elapsedNow() > IGNORED_AFTER) {
                        sharesAudio = false
                        throw SpeechException("the recognizer doesn't read the recording")
                    }
                    delay(20.milliseconds)
                }
            }
        }
    }

    override suspend fun listen(language: String, recognizer: Recognizer, stop: Job, level: (Float) -> Unit, heard: (String, Boolean) -> Unit): String =
        Transcript(recognizer, request(language), heard, level).record(stop) { stop.isCompleted }

    /** One text from as many recognizer sessions as it takes: many recognizers stop at the first pause. */
    private inner class Transcript(
        private val recognizer: Recognizer,
        private val intent: Intent,
        private val heard: (String, Boolean) -> Unit,
        private val level: (Float) -> Unit = {},
    ) {
        private var settled = ""
        private var open = ""

        suspend fun record(stop: Job? = null, done: () -> Boolean): String {
            var failures = 0
            while (true) {
                if (session(stop)) failures = 0 else if (++failures == TRIES) throw SpeechException("the recognizer doesn't start")
                if (done()) return settled
                delay(RESTART * (failures + 1))
            }
        }

        private fun settle(text: String) {
            settled = joined(settled, text)
            open = ""
            heard(settled, true)
        }

        /** False when the recognizer wasn't there. */
        private suspend fun session(stop: Job?): Boolean = coroutineScope {
            val signals = Channel<Signal>(Channel.UNLIMITED)
            val speech = create(recognizer)
            var stopping: Job? = null
            try {
                speech.setRecognitionListener(Listener(signals, level))
                speech.startListening(intent)
                stopping = stop?.let { launch { it.join(); speech.stopListening() } }
                var ready = false
                for (signal in signals) {
                    when (signal) {
                        Signal.Ready -> ready = true
                        is Signal.Partial -> {
                            open = signal.text
                            heard(joined(settled, open), false)
                        }
                        is Signal.Segment -> settle(signal.text)
                        is Signal.Result -> {
                            settle(signal.text.ifEmpty { open })
                            // Some recognizers deliver the rest of what they heard right after the first result.
                            withTimeoutOrNull(LINGER) { for (more in signals) if (more is Signal.Result) settle(more.text) }
                            return@coroutineScope true
                        }
                        Signal.End -> {
                            if (open.isNotEmpty()) settle(open)
                            return@coroutineScope true
                        }
                        is Signal.Error -> {
                            if (open.isNotEmpty()) settle(open)
                            val silence = signal.code == SpeechRecognizer.ERROR_NO_MATCH || signal.code == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
                            if (silence || stop?.isCompleted == true) return@coroutineScope true
                            if (!ready && signal.code in ABSENT) return@coroutineScope false
                            throw SpeechException("recognizer error ${signal.code}")
                        }
                    }
                }
                true
            } finally {
                stopping?.cancel()
                speech.destroy()
            }
        }
    }

    private sealed interface Signal {
        data object Ready : Signal

        /** Replaces the one before it. */
        data class Partial(val text: String) : Signal

        data class Segment(val text: String) : Signal

        data class Result(val text: String) : Signal

        data object End : Signal

        data class Error(val code: Int) : Signal
    }

    private class Listener(private val signals: Channel<Signal>, private val level: (Float) -> Unit) : RecognitionListener {
        private fun Bundle?.text() = this?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()?.trim().orEmpty()

        override fun onReadyForSpeech(params: Bundle?) = send(Signal.Ready)

        /** Google's recognizer keeps the words it isn't sure of apart. */
        override fun onPartialResults(results: Bundle?) =
            send(Signal.Partial(joined(results.text(), results?.getStringArrayList(UNSTABLE)?.firstOrNull().orEmpty())))

        override fun onSegmentResults(results: Bundle) = send(Signal.Segment(results.text()))

        override fun onEndOfSegmentedSession() = send(Signal.End)

        override fun onResults(results: Bundle?) = send(Signal.Result(results.text()))

        override fun onError(error: Int) = send(Signal.Error(error))

        /** From about -2 to 10 dB. */
        override fun onRmsChanged(rms: Float) = level(((rms + 2) / 12).coerceIn(0f, 1f))

        override fun onBeginningOfSpeech() = Unit

        override fun onBufferReceived(buffer: ByteArray?) = Unit

        override fun onEndOfSpeech() = Unit

        override fun onEvent(type: Int, params: Bundle?) = Unit

        private fun send(signal: Signal) {
            signals.trySend(signal)
        }
    }

    private companion object {
        const val UNSTABLE = "android.speech.extra.UNSTABLE_TEXT"
        val IGNORED_AFTER = 4.seconds
        val LINGER = 150.milliseconds
        val RESTART = 100.milliseconds
        const val TRIES = 5

        /** The recognizer of the recording before is still going away. */
        val ABSENT = setOf(SpeechRecognizer.ERROR_RECOGNIZER_BUSY, 11 /* ERROR_SERVER_DISCONNECTED, from Android 12 */)
    }
}

private fun ParcelFileDescriptor.isEmpty(): Boolean =
    try {
        FileInputStream(fileDescriptor).available() == 0
    } catch (_: IOException) {
        true
    }
