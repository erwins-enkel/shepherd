package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.AddressException
import run.shepherd.android.server.PairingLink
import run.shepherd.android.server.ServerAddress
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignInProblem

/** The form. The password is in here only, never in the saved state of the activity. */
data class ConnectUiState(
    val address: String = "",
    val password: String = "",
    val addressError: AddressError? = null,
    val problem: SignInProblem? = null,
    val busy: Boolean = false,
    val scanning: Boolean = false,
    /** The last attempt worked. Until [ConnectViewModel.acknowledge]. */
    val connected: Boolean = false,
) {
    override fun toString() = "ConnectUiState($address, $addressError, $problem, busy=$busy, scanning=$scanning)"
}

class ConnectViewModel(private val servers: Servers) : ViewModel() {
    private val mutableState = MutableStateFlow(ConnectUiState())
    val state: StateFlow<ConnectUiState> = mutableState.asStateFlow()

    init {
        // A known server without a sign-in: only the password or a scan is missing.
        viewModelScope.launch {
            servers.state.collect { known ->
                val profile = known.profiles.firstOrNull { known.signedIn(it.id) == null }
                if (profile != null && known.connections.isEmpty()) {
                    mutableState.update { if (it.address.isEmpty()) it.copy(address = profile.address) else it }
                }
            }
        }
    }

    fun acknowledge() = mutableState.update { it.copy(connected = false) }

    fun editAddress(address: String) =
        mutableState.update { it.copy(address = address, addressError = null, problem = null) }

    fun editPassword(password: String) = mutableState.update { it.copy(password = password, problem = null) }

    fun signIn() {
        val form = state.value
        if (form.busy || form.password.isEmpty()) return
        val baseUrl =
            try {
                ServerAddress.parse(form.address)
            } catch (e: AddressException) {
                mutableState.update { it.copy(addressError = e.error, problem = null) }
                return
            }
        run { servers.signIn(baseUrl, form.password) }
    }

    fun openScanner() = mutableState.update { it.copy(scanning = true, problem = null) }

    fun closeScanner() = mutableState.update { it.copy(scanning = false) }

    fun dismissProblem() = mutableState.update { it.copy(problem = null) }

    /** What was scanned here or opened from the system camera. */
    fun openLink(raw: String) {
        closeScanner()
        if (state.value.busy) return
        val link = PairingLink.parse(raw)
        if (link == null) mutableState.update { it.copy(problem = SignInProblem.NotAPairingCode) }
        else run { servers.pair(link) }
    }

    private fun run(attempt: suspend () -> SignInProblem?) {
        mutableState.update { it.copy(busy = true, addressError = null, problem = null) }
        viewModelScope.launch {
            val problem = attempt()
            mutableState.update {
                if (problem == null) ConnectUiState(connected = true) else it.copy(busy = false, password = "", problem = problem)
            }
        }
    }
}
