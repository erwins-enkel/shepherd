package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.AddressException
import run.shepherd.android.server.ServerAddress
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerProfile
import run.shepherd.android.server.ServerState

data class ConnectUiState(
    val address: String = "",
    val addressError: AddressError? = null,
    /** Null until a check was started for [address]. */
    val server: ServerState? = null,
)

class ConnectViewModel(
    private val http: OkHttpClient = OkHttpClient.Builder().callTimeout(10, TimeUnit.SECONDS).build(),
) : ViewModel() {
    private val mutableState = MutableStateFlow(ConnectUiState())
    val state: StateFlow<ConnectUiState> = mutableState.asStateFlow()

    private var check: Job? = null

    /** A result only ever belongs to the address on screen, so editing drops it. */
    fun editAddress(address: String) {
        check?.cancel()
        mutableState.value = ConnectUiState(address)
    }

    fun connect() {
        check?.cancel()
        val address = mutableState.value.address
        val baseUrl =
            try {
                ServerAddress.parse(address)
            } catch (e: AddressException) {
                mutableState.value = ConnectUiState(address, addressError = e.error)
                return
            }
        val connection = ServerConnection(ServerProfile(baseUrl), http)
        mutableState.value = ConnectUiState(address, server = connection.state.value)
        check =
            viewModelScope.launch {
                launch { connection.check() }
                connection.state.collect { server -> mutableState.update { it.copy(server = server) } }
            }
    }
}
