package run.shepherd.android.dictation

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import androidx.core.content.ContextCompat
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.sqrt
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.consumeAsFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import run.shepherd.android.dictation.ClipAudio.Companion.bytes

class AndroidMicrophone(private val context: Context) : Microphone {
    private val audio = context.getSystemService(AudioManager::class.java)

    // Doesn't suspend, so a cancelled start can't leave the microphone on.
    override suspend fun open(scope: CoroutineScope): Recording {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
            throw DictationException(Notice.Denied)
        val record =
            try {
                AudioRecord(
                    MediaRecorder.AudioSource.VOICE_RECOGNITION,
                    ClipAudio.SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    // Survives a phone that is busy for a moment.
                    2.seconds.bytes,
                )
            } catch (_: IllegalArgumentException) {
                throw DictationException(Notice.Failed)
            }
        val sounds = Channel<Sound>(Channel.UNLIMITED)
        val silenced =
            object : AudioManager.AudioRecordingCallback() {
                override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                    if (configs.any { it.clientAudioSessionId == record.audioSessionId && it.isClientSilenced }) sounds.trySend(Sound.Silenced)
                }
            }
        if (record.state == AudioRecord.STATE_INITIALIZED) {
            record.registerAudioRecordingCallback(ContextCompat.getMainExecutor(context), silenced)
            record.startRecording()
        }
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            record.release()
            throw DictationException(Notice.Failed)
        }
        // Music would end up in the text.
        val quiet =
            AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ASSISTANT).build())
                .build()
        audio.requestAudioFocus(quiet)
        val closed = AtomicBoolean()
        val reading =
            scope.launch(Dispatchers.IO) {
                val pcm = ByteArray(50.milliseconds.bytes)
                while (isActive && !closed.get()) {
                    val count = record.read(pcm, 0, pcm.size)
                    if (count < 0) {
                        sounds.trySend(Sound.Silenced)
                        break
                    }
                    if (count > 0) pcm.copyOf(count).let { sounds.trySend(Sound.Audio(it, loudness(it))) }
                }
            }
        reading.invokeOnCompletion {
            record.unregisterAudioRecordingCallback(silenced)
            record.release()
            audio.abandonAudioFocusRequest(quiet)
            sounds.close()
        }
        return AndroidRecording(sounds, closed, reading)
    }

    private class AndroidRecording(channel: Channel<Sound>, private val closed: AtomicBoolean, private val reading: Job) : Recording {
        override val sounds = channel.consumeAsFlow()

        override suspend fun close() {
            closed.set(true)
            reading.join()
        }
    }
}

/** Between 0 and 1; talking is somewhere in the middle. */
private fun loudness(pcm: ByteArray): Float {
    val samples = ByteBuffer.wrap(pcm).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
    var energy = 0.0
    for (index in 0 until samples.limit()) energy += (samples[index] / 32768.0).let { it * it }
    return (sqrt(energy / samples.limit().coerceAtLeast(1)) * 5).toFloat().coerceAtMost(1f)
}
