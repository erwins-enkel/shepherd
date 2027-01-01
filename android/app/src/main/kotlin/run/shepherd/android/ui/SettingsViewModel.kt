package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignInProblem

data class SettingsUiState(val signingOut: Boolean = false, val problem: SignInProblem? = null)

class SettingsViewModel(private val servers: Servers) : ViewModel() {
    private val mutableState = MutableStateFlow(SettingsUiState())
    val state: StateFlow<SettingsUiState> = mutableState.asStateFlow()

    fun signOut(connection: ServerConnection) {
        if (state.value.signingOut) return
        mutableState.value = SettingsUiState(signingOut = true)
        viewModelScope.launch { mutableState.value = SettingsUiState(problem = servers.remove(connection.profile.id)) }
    }
}
