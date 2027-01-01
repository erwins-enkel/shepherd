package run.shepherd.android.ui

import android.os.SystemClock
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay

/** Without [MotionRest.watch] everything rests. */
val LocalMotionRest = staticCompositionLocalOf { MotionRest() }

/**
 * Lets endless animations rest after a minute in which nothing happened, and whenever the app isn't in front
 * (`ui/src/lib/motion-settle.ts`).
 */
class MotionRest(private val now: () -> Long = SystemClock::uptimeMillis) {
    var awake by mutableStateOf(false)
        private set

    /**
     * Android's setting for how long animations take: 0 when the operator removed them. Compose has it too
     * (`MotionDurationScale`), but misses a change made while the app is in the background.
     */
    var scale by mutableFloatStateOf(1f)

    private var watched = false
    private var lastWake = 0L
    private val woken = Channel<Unit>(Channel.CONFLATED)

    /** Called for every touch and key. */
    fun wake() {
        lastWake = now()
        if (!watched || awake) return
        awake = true
        woken.trySend(Unit)
    }

    /** Runs while the app is in front. */
    suspend fun watch() {
        watched = true
        wake()
        try {
            while (true) {
                val left = lastWake + REST_AFTER_MS - now()
                if (left > 0) delay(left)
                else {
                    awake = false
                    woken.receive()
                }
            }
        } finally {
            watched = false
            awake = false
        }
    }

    companion object {
        const val REST_AFTER_MS = 60_000L
    }
}
