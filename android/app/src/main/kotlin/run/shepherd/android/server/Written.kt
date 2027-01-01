package run.shepherd.android.server

import java.io.IOException
import kotlinx.serialization.SerializationException
import retrofit2.Response
import run.shepherd.android.machines.MachineRefusal

/** What became of a write that is sent only once. */
sealed interface Written<out T> {
    data class Done<T>(val value: T) : Written<T>

    /** Shepherd said no. [code] is null when it gave none, [reason] is what it said, [machine] what a machine lacks. */
    data class Refused(val code: String?, val reason: String = "", val machine: MachineRefusal? = null) : Written<Nothing>

    /** The request never left. */
    data object Offline : Written<Nothing>

    /** The request left, and no usable answer came back: it may have been carried out. */
    data object Lost : Written<Nothing>
}

internal fun <T, R> Written<T>.map(value: (T) -> R): Written<R> =
    when (this) {
        is Written.Done -> Written.Done(value(this.value))
        is Written.Refused -> this
        Written.Offline -> Written.Offline
        Written.Lost -> Written.Lost
    }

/**
 * Sends [request] once, through a client built on [sendingOnce]. [onServerError] says what Shepherd's own
 * answer of 500 and above means; null, and any such answer that isn't Shepherd's, leaves it open.
 */
internal suspend fun <T> written(
    onSignInExpired: () -> Unit,
    request: suspend () -> Response<T>,
    onServerError: (Refusal) -> Written<T>? = { null },
    valid: (T) -> Boolean = { true },
): Written<T> {
    val response =
        try {
            request()
        } catch (_: SerializationException) {
            return Written.Lost
        } catch (e: IOException) {
            return if (e.answerLost()) Written.Lost else Written.Offline
        }
    if (response.isSuccessful) return response.body()?.takeIf(valid)?.let { Written.Done(it) } ?: Written.Lost
    // Only Shepherd's own refusal says that nothing was done.
    val refusal = response.refusal() ?: return Written.Lost
    if (response.code() >= 500) return onServerError(refusal) ?: Written.Lost
    if (response.code() == 401) onSignInExpired()
    return Written.Refused(refusal.code, refusal.error, refusal.placement)
}
