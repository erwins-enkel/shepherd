package run.shepherd.android.ui

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.util.UUID
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignInProblem

/** The changes to the known servers that the operator asks for. */
class SettingsViewModel(private val servers: Servers) : ViewModel() {
    private val mutableProblems = MutableStateFlow<Map<UUID, SignInProblem>>(emptyMap())

    /** Why the last change to a server didn't work. */
    val problems: StateFlow<Map<UUID, SignInProblem>> = mutableProblems.asStateFlow()

    fun connect(server: UUID) = change(server) { servers.connect(server) }

    fun disconnect(server: UUID) = change(server) { servers.disconnect(server) }

    fun rename(server: UUID, name: String) = change(server) { servers.rename(server, name) }

    fun remove(server: UUID) = change(server) { servers.remove(server) }

    private fun change(server: UUID, attempt: suspend () -> SignInProblem?) {
        mutableProblems.update { it - server }
        viewModelScope.launch { attempt()?.let { problem -> mutableProblems.update { it + (server to problem) } } }
    }
}
