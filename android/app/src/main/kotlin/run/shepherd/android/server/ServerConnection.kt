package run.shepherd.android.server

import java.io.IOException
import java.net.ProtocolException
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.SerializationException
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import run.shepherd.android.client.shepherdApi

/** One Shepherd the app talks to. */
data class ServerProfile(val baseUrl: HttpUrl, val id: UUID = UUID.randomUUID())

/** What the app knows about a server. */
sealed interface ServerState {
    data object Checking : ServerState

    /** A Shepherd answered. */
    data class Reachable(val version: String) : ServerState

    data class Failed(val problem: ServerProblem) : ServerState
}

sealed interface ServerProblem {
    /** No answer: refused, timed out, unknown host, TLS failure. */
    data object Unreachable : ServerProblem

    /** Something answered, but not a Shepherd. */
    data object NotShepherd : ServerProblem

    data class ServerFailure(val status: Int) : ServerProblem
}

/**
 * The one connection to one server. Everything known about that server belongs here, not to the
 * app, so that several servers can sit side by side.
 */
class ServerConnection(val profile: ServerProfile, http: OkHttpClient) {
    private val api = shepherdApi(profile.baseUrl, http)
    private val mutableState = MutableStateFlow<ServerState>(ServerState.Checking)
    val state: StateFlow<ServerState> = mutableState.asStateFlow()

    /** Asks the server who it is. Only a complete health answer counts as reachable. */
    suspend fun check() {
        mutableState.value = ServerState.Checking
        mutableState.value =
            try {
                val response = api.getHealth()
                val health = response.body()
                when {
                    response.code() >= 500 -> ServerState.Failed(ServerProblem.ServerFailure(response.code()))
                    health == null || !health.ok || health.version.isBlank() -> ServerState.Failed(ServerProblem.NotShepherd)
                    else -> ServerState.Reachable(health.version)
                }
            } catch (_: SerializationException) {
                ServerState.Failed(ServerProblem.NotShepherd)
            } catch (_: ProtocolException) {
                // Whatever listens there does not speak HTTP.
                ServerState.Failed(ServerProblem.NotShepherd)
            } catch (_: IOException) {
                ServerState.Failed(ServerProblem.Unreachable)
            }
    }
}
