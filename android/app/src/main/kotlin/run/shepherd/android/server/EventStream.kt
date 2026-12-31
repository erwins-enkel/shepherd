package run.shepherd.android.server

import java.io.IOException
import java.util.concurrent.TimeUnit
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.select
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import run.shepherd.android.api.models.Error
import run.shepherd.android.client.ShepherdJson

sealed interface StreamEvent {
    data object Connected : StreamEvent

    /** Something changed on the server. [name] is the raw one: the contract types only some. */
    data class Frame(val name: String, val data: JsonElement) : StreamEvent

    /** The next attempt follows by itself. [problem] is null when the socket had been open. */
    data class Lost(val problem: ServerProblem?) : StreamEvent

    /** The server doesn't accept the token. The stream has ended. */
    data object Refused : StreamEvent
}

/**
 * The server's `/events` socket (`EventStream.swift`): it reconnects by itself, waiting longer
 * after every attempt that fails, and tells the server whether the app is in use.
 */
class EventStream(
    baseUrl: HttpUrl,
    http: OkHttpClient,
    private val time: TimeSource = TimeSource.Monotonic,
    private val wait: suspend (Duration) -> Unit = { delay(it) },
) {
    private sealed interface Signal {
        data object Opened : Signal

        data class Text(val text: String) : Signal

        data class Ended(val problem: ServerProblem?) : Signal

        data object Refused : Signal
    }

    private enum class Command { ReconnectNow, Fail }

    // The call timeout of [http] ends with the handshake; the ping notices a network that is gone.
    private val client = http.newBuilder().pingInterval(20, TimeUnit.SECONDS).build()
    private val request = Request.Builder().url(eventsUrl(baseUrl)).build()
    private val commands = Channel<Command>(Channel.CONFLATED)
    private val presence = Any()
    private var active = false
    private var open: WebSocket? = null

    /** Whether the app is in use. While it is, the server sends no push. */
    fun setActive(value: Boolean) =
        synchronized(presence) {
            if (active != value) {
                active = value
                open?.sendPresence()
            }
        }

    /** Opens a fresh socket at once, also in the middle of a wait. */
    fun reconnectNow() {
        commands.trySend(Command.ReconnectNow)
    }

    /** The connection turned out useless: drops it and tries again after the usual wait. */
    fun fail() {
        commands.trySend(Command.Fail)
    }

    /** Runs until the caller is cancelled or the server refuses the token. */
    suspend fun run(emit: suspend (StreamEvent) -> Unit) {
        while (commands.tryReceive().isSuccess) Unit
        var pause = FIRST_PAUSE
        while (true) {
            when (val end = connection(emit)) {
                End.Refused -> return emit(StreamEvent.Refused)
                End.Replaced -> pause = FIRST_PAUSE
                is End.Gone -> {
                    if (end.healthy) pause = FIRST_PAUSE
                    val replaced = !waitOut(pause)
                    pause = if (end.healthy || replaced) FIRST_PAUSE else minOf(pause * 2, LONGEST_PAUSE)
                }
            }
        }
    }

    private sealed interface End {
        data object Refused : End

        data object Replaced : End

        data class Gone(val healthy: Boolean) : End
    }

    /** One socket from its first request to its end. */
    private suspend fun connection(emit: suspend (StreamEvent) -> Unit): End {
        val signals = Channel<Signal>(Channel.UNLIMITED)
        val socket = client.newWebSocket(request, Listener(signals))
        val started = time.markNow()
        var opened = false
        var heard = false
        try {
            while (true) {
                val next =
                    select<Any> {
                        commands.onReceive { it }
                        signals.onReceive { it }
                    }
                when (next) {
                    Signal.Opened -> {
                        opened = true
                        synchronized(presence) {
                            open = socket
                            socket.sendPresence()
                        }
                        emit(StreamEvent.Connected)
                    }
                    is Signal.Text -> {
                        heard = true
                        frame(next.text)?.let { emit(it) }
                    }
                    Signal.Refused -> return End.Refused
                    is Signal.Ended -> {
                        emit(StreamEvent.Lost(if (opened) null else next.problem))
                        return End.Gone(opened && (heard || started.elapsedNow() >= HEALTHY_AFTER))
                    }
                    Command.ReconnectNow -> {
                        if (opened) emit(StreamEvent.Lost(null))
                        return End.Replaced
                    }
                    Command.Fail -> {
                        if (opened) emit(StreamEvent.Lost(null))
                        return End.Gone(healthy = false)
                    }
                }
            }
        } finally {
            synchronized(presence) { open = null }
            // Unlike a close, this can't linger while the network is down.
            socket.cancel()
        }
    }

    /** False when [reconnectNow] cut it short. */
    private suspend fun waitOut(pause: Duration): Boolean = coroutineScope {
        val timer = launch { wait(pause) }
        var finished: Boolean? = null
        while (finished == null) {
            finished =
                select {
                    timer.onJoin { true }
                    // A failure reported this late is about the socket that is already gone.
                    commands.onReceive { if (it == Command.ReconnectNow) false else null }
                }
        }
        timer.cancel()
        finished
    }

    private fun WebSocket.sendPresence() {
        send("""{"type":"presence","active":$active}""")
    }

    /** Null for a frame that isn't one: dropped, and never logged with its content. */
    private fun frame(text: String): StreamEvent.Frame? {
        val envelope =
            try {
                ShepherdJson.parseToJsonElement(text) as? JsonObject
            } catch (_: SerializationException) {
                null
            }
        val name = (envelope?.get("event") as? JsonPrimitive)?.takeIf { it.isString }?.content
        val data = envelope?.get("data")
        return if (name != null && data != null) StreamEvent.Frame(name, data) else null
    }

    private class Listener(private val signals: Channel<Signal>) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            signals.trySend(Signal.Opened)
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            signals.trySend(Signal.Text(text))
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            signals.trySend(Signal.Ended(null))
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            signals.trySend(
                when {
                    response == null -> Signal.Ended(ServerProblem.Unreachable)
                    response.code == 401 && response.isShepherds() -> Signal.Refused
                    response.code >= 500 -> Signal.Ended(ServerProblem.ServerFailure(response.code))
                    else -> Signal.Ended(ServerProblem.NotShepherd)
                }
            )
        }

        /** Something in between, such as a hotel's login page, says nothing about the token. */
        private fun Response.isShepherds(): Boolean =
            try {
                ShepherdJson.decodeFromString<Error>(body.string())
                true
            } catch (_: SerializationException) {
                false
            } catch (_: IOException) {
                false
            }
    }

    companion object {
        private val FIRST_PAUSE = 1.seconds
        private val LONGEST_PAUSE = 30.seconds
        private val HEALTHY_AFTER = 5.seconds

        /** Below the server's own path, so a server behind a path prefix works too. */
        fun eventsUrl(baseUrl: HttpUrl): HttpUrl =
            baseUrl.newBuilder().addPathSegment("events").query(null).fragment(null).build()
    }
}
