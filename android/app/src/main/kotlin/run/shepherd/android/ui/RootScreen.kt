package run.shepherd.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.push.PushStore
import run.shepherd.android.server.Servers

/** Signed out: the form or the scanner. Signed in: the session list, and over it a session, an epic, a recap, a new task or the settings. */
@Composable
fun RootScreen(
    servers: Servers,
    pushes: PushStore,
    noteTarget: NoteTargetViewModel,
    connect: ConnectViewModel,
    herd: HerdViewModel,
    settings: SettingsViewModel,
) {
    val known by servers.state.collectAsStateWithLifecycle()
    val form by connect.state.collectAsStateWithLifecycle()
    val settingsState by settings.state.collectAsStateWithLifecycle()
    val tapped by noteTarget.target.collectAsStateWithLifecycle()
    val connection = known.connections.firstOrNull()
    when {
        !known.restored -> Surface(Modifier.fillMaxSize()) {}
        connection != null -> {
            var inSettings by rememberSaveable(connection.profile.id.toString()) { mutableStateOf(false) }
            var composing by rememberSaveable(connection.profile.id.toString()) { mutableStateOf(false) }
            // The open session last, below it those it was reached from.
            var sessions by rememberSaveable(connection.profile.id.toString()) { mutableStateOf(listOf<String>()) }
            val session = sessions.lastOrNull()
            // The finished session whose recap is open.
            var recap by rememberSaveable(connection.profile.id.toString()) { mutableStateOf<String?>(null) }
            // A session or a new task opened from it covers it.
            var epic by rememberSaveable(connection.profile.id.toString()) { mutableStateOf<EpicKey?>(null) }
            // Keeps where a screen was scrolled to while another one covers it.
            val screens = rememberSaveableStateHolder()
            LaunchedEffect(tapped) {
                val target = tapped ?: return@LaunchedEffect
                noteTarget.target.value = null
                if (target.server == connection.profile.id && target.session != null) {
                    inSettings = false
                    composing = false
                    recap = null
                    epic = null
                    sessions = listOf(target.session)
                }
            }
            NotificationPermission(connection, pushes)
            when {
                inSettings -> {
                    BackHandler { inSettings = false }
                    SettingsScreen(connection, settingsState, { inSettings = false }) { settings.signOut(connection) }
                }
                session != null -> {
                    val back = {
                        sessions = sessions.dropLast(1)
                        screens.removeState(session)
                    }
                    BackHandler(onBack = back)
                    screens.SaveableStateProvider(session) {
                        val open = { next: String -> sessions = sessions.takeWhile { it != next } + next }
                        SessionScreen(connection, session, back, open) { replacement ->
                            back()
                            open(replacement)
                        }
                    }
                }
                composing ->
                    NewTaskScreen(connection, { composing = false }) {
                        composing = false
                        sessions = listOf(it)
                    }
                epic != null ->
                    epic?.let { key ->
                        val back = {
                            epic = null
                            screens.removeState(key)
                        }
                        BackHandler(onBack = back)
                        screens.SaveableStateProvider(key) {
                            EpicScreen(connection, key, back, { sessions = listOf(it) }) { composing = true }
                        }
                    }
                recap != null -> {
                    BackHandler { recap = null }
                    recap?.let { id -> RecapScreen(connection, id) { recap = null } }
                }
                else ->
                    screens.SaveableStateProvider("list") {
                        HerdScreen(connection, herd, { sessions = listOf(it) }, { recap = it }, { epic = it }, onNew = { composing = true }) {
                            inSettings = true
                        }
                    }
            }
            // A link was opened although the app is signed in.
            form.problem?.let { problem ->
                AlertDialog(
                    onDismissRequest = connect::dismissProblem,
                    text = { Text(messageText(message(problem))) },
                    confirmButton = {
                        TextButton(connect::dismissProblem) { Text(stringResource(R.string.common_close)) }
                    },
                )
            }
        }
        // Signed out since: the notification has nowhere to lead.
        tapped != null -> LaunchedEffect(tapped) { noteTarget.target.value = null }
        form.scanning -> ScanScreen(onCode = connect::openLink, onCancel = connect::closeScanner)
        else -> ConnectScreen(form, known.notices, connect)
    }
}
