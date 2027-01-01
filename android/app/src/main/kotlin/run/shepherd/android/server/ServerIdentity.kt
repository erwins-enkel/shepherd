package run.shepherd.android.server

import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import run.shepherd.android.api.apis.DefaultApi

/** Which Shepherd a server is, however it is reached. */
data class Identity(
    /** How other servers call it in the sessions they mirror from it. */
    val instance: String,
    /** It can pass on the notifications of its machines and leave some out. Null until it said so itself. */
    val relaysPush: Boolean?,
)

/** Asks one server who it is (`IOSInstanceIdentity.swift`). */
class ServerIdentity(private val api: DefaultApi, saved: Identity?, private val save: suspend (Identity) -> Unit) {
    private val mutableState = MutableStateFlow(saved)

    /** Null while it isn't known, which it never is for a server too old to say. */
    val state: StateFlow<Identity?> = mutableState.asStateFlow()

    /** Asks whenever the server becomes reachable, and then until there is any answer. */
    suspend fun follow(reachable: Flow<Boolean>) =
        reachable.distinctUntilChanged().collectLatest { if (it) ask() }

    private suspend fun ask() {
        var pause = 2.seconds
        while (true) {
            try {
                val answer = answer { api.getInstance() }.body() ?: return
                if (answer.instanceId.isBlank()) return
                val identity = Identity(answer.instanceId, answer.pushRelay == true)
                mutableState.value = identity
                return save(identity)
            } catch (e: ServerProblemException) {
                // An answer, just not a usable one. Asking again wouldn't change it.
                if (e.problem != ServerProblem.Unreachable) return
            }
            delay(pause)
            pause = (pause * 2).coerceAtMost(30.seconds)
        }
    }
}
