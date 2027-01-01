package run.shepherd.android.dictation

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first

/**
 * A part of a recording: 16 kHz mono PCM16. It grows while it is recorded, so a recognizer that starts
 * late still hears all of it. Kept in memory only. Used from one thread.
 */
class ClipAudio {
    private val parts = mutableListOf<ByteArray>()
    private val mutableSize = MutableStateFlow(0)
    private val mutableClosed = MutableStateFlow(false)
    val size: Int
        get() = mutableSize.value

    fun hasRoomFor(pcm: ByteArray) = size + pcm.size <= LIMIT.bytes

    fun append(pcm: ByteArray) {
        parts += pcm
        mutableSize.value += pcm.size
    }

    /** Nothing more is recorded into it. */
    fun close() {
        mutableClosed.value = true
    }

    /** The [index]th piece, once it is recorded; null after the last one. */
    suspend fun part(index: Int): ByteArray? {
        while (index >= parts.size) {
            if (mutableClosed.value) return null
            val known = size
            combine(mutableSize, mutableClosed) { size, closed -> size != known || closed }.first { it }
        }
        return parts[index]
    }

    /** With the header of `ui/src/lib/wav.ts`. */
    fun wav(): ByteArray =
        ByteBuffer.allocate(HEADER + size)
            .order(ByteOrder.LITTLE_ENDIAN)
            .apply {
                put("RIFF".toByteArray()).putInt(HEADER - 8 + size).put("WAVEfmt ".toByteArray())
                putInt(16).putShort(1).putShort(1).putInt(SAMPLE_RATE).putInt(SAMPLE_RATE * 2).putShort(2).putShort(16)
                put("data".toByteArray()).putInt(size)
                parts.forEach(::put)
            }
            .array()

    companion object {
        const val SAMPLE_RATE = 16_000
        const val HEADER = 44

        /** The plugin takes 60 seconds. */
        val LIMIT = 55.seconds

        /** How much PCM16 this long a recording has. */
        val Duration.bytes: Int
            get() = (inWholeMilliseconds * SAMPLE_RATE * 2 / 1000).toInt()
    }
}
