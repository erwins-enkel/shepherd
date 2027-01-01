package run.shepherd.android.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.util.UUID
import run.shepherd.android.QuickActions
import run.shepherd.android.R
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.commands.CommandAction
import run.shepherd.android.commands.CommandAvailability
import run.shepherd.android.commands.CommandPins
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.push.PushStore
import run.shepherd.android.server.ServerNotice
import run.shepherd.android.server.Servers
import run.shepherd.android.server.ServersState
import run.shepherd.android.updates.AppUpdate

/**
 * No server connected: the form or the scanner. Else the session list of all of them, and over it whatever was
 * opened. [onCommandBar] gets what opens the command bar, and null while it can't be.
 */
@Composable
fun RootScreen(
    servers: Servers,
    pushes: PushStore,
    update: AppUpdate,
    noteTarget: NoteTargetViewModel,
    connect: ConnectViewModel,
    herd: HerdViewModel,
    settings: SettingsViewModel,
    quickActions: QuickActions,
    pins: CommandPins,
    onCommandBar: ((() -> Unit)?) -> Unit,
) {
    val known by servers.state.collectAsStateWithLifecycle()
    val form by connect.state.collectAsStateWithLifecycle()
    val tapped by noteTarget.target.collectAsStateWithLifecycle()
    var adding by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(form.connected) {
        if (form.connected) {
            adding = false
            connect.acknowledge()
        }
    }
    val target = tapped
    if (known.restored && target != null)
        LaunchedEffect(target) {
            // A disconnected server still sends. Without a sign-in the notification has nowhere to lead.
            val lost = known.signedIn(target.server) == null || servers.connect(target.server) != null
            if (lost) noteTarget.target.value = null
            else if (target.session != null) {
                // [Connected] opens the session, and it isn't there while one of these is.
                adding = false
                connect.closeScanner()
            }
        }
    val chosen = quickActions.pending
    if (known.restored && chosen != null)
        LaunchedEffect(chosen) {
            // Without a server there is nowhere to start a task: the app opens on the form.
            if (known.connections.isEmpty()) quickActions.reset()
            else {
                // [Connected] opens New Task, and it isn't there while one of these is.
                adding = false
                connect.closeScanner()
            }
        }
    val notices: @Composable () -> Unit = { Notices(known, servers::dismiss) }
    val add = { address: String? ->
        connect.dismissProblem()
        if (address != null) connect.editAddress(address)
        adding = true
    }
    when {
        !known.restored -> Surface(Modifier.fillMaxSize()) {}
        form.scanning -> ScanScreen(onCode = connect::openLink, onCancel = connect::closeScanner)
        known.connections.isEmpty() ->
            ConnectScreen(form, connect, notices) {
                // The form above is the way back in to a server without a sign-in.
                if (known.profiles.isNotEmpty()) {
                    Title(stringResource(R.string.native_welcome_saved_title))
                    ServersView(known, settings, connect::editAddress)
                }
            }
        adding -> {
            BackHandler { adding = false }
            ConnectScreen(form, connect, notices, onBack = { adding = false })
        }
        else -> {
            NotificationPermission(known.connections, pushes)
            Connected(known, update, noteTarget, herd, settings, quickActions, pins, onCommandBar, notices, add)
            // A link was opened although the form isn't on the screen.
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
    }
}

@Composable
private fun Notices(known: ServersState, onDismiss: (ServerNotice) -> Unit) {
    for (notice in known.notices)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) { StatusLine(noticeText(notice, named = known.profiles.size > 1), Palette.Amber) }
            TextButton({ onDismiss(notice) }) { Text(stringResource(R.string.owed_dismiss)) }
        }
}

/** Everything that is opened names its server. What belongs to one that is disconnected closes. */
@Composable
private fun Connected(
    known: ServersState,
    update: AppUpdate,
    noteTarget: NoteTargetViewModel,
    herd: HerdViewModel,
    settings: SettingsViewModel,
    quickActions: QuickActions,
    pins: CommandPins,
    onCommandBar: ((() -> Unit)?) -> Unit,
    notices: @Composable () -> Unit,
    onAdd: (String?) -> Unit,
) {
    val tapped by noteTarget.target.collectAsStateWithLifecycle()
    var inSettings by rememberSaveable { mutableStateOf(false) }
    var newTaskOn by rememberSaveable { mutableStateOf<UUID?>(null) }
    // The open session last, below it those it was reached from.
    var sessions by rememberSaveable { mutableStateOf(listOf<SessionKey>()) }
    // The finished session whose recap is open.
    var recap by rememberSaveable { mutableStateOf<SessionKey?>(null) }
    // A session opened from it covers it.
    var epic by rememberSaveable { mutableStateOf<ServerEpic?>(null) }
    // The open screen of the repository settings last. They cover everything but a new task.
    var places by rememberSaveable { mutableStateOf(listOf<RepoPlace>()) }
    var searching by rememberSaveable { mutableStateOf(false) }
    val connected = known.connections.map { it.profile.id }
    LaunchedEffect(connected) {
        sessions = sessions.filter { it.server in connected }
        recap = recap?.takeIf { it.server in connected }
        epic = epic?.takeIf { it.server in connected }
        newTaskOn = newTaskOn?.takeIf { it in connected }
        places = places.filter { it.server == null || it.server in connected }
    }
    // Keeps where a screen was scrolled to while another one covers it.
    val screens = rememberSaveableStateHolder()
    LaunchedEffect(tapped, connected) {
        val target = tapped?.takeIf { it.server in connected } ?: return@LaunchedEffect
        noteTarget.target.value = null
        val at =
            noteSession(
                target,
                known.connections.map { connection ->
                    val own = connection.feed.state.value.herd.sessions.map { it.id }.toSet()
                    NoteServer(connection.profile.id, connection.identity.state.value?.instance, own)
                },
            ) ?: return@LaunchedEffect
        inSettings = false
        places = emptyList()
        newTaskOn = null
        recap = null
        epic = null
        searching = false
        sessions = listOf(at)
    }
    LaunchedEffect(quickActions.pending, connected) {
        if (quickActions.pending == null) return@LaunchedEffect
        searching = false
        // One that is open already goes on.
        if (newTaskOn == null) newTaskOn = herd.newTaskServer(known.connections)
        quickActions.opened()
    }
    LaunchedEffect(newTaskOn == null) { if (newTaskOn == null) quickActions.closed() }
    // In one step with the effect above: a screen never gets a connection that is closed.
    val session = sessions.lastOrNull()?.takeIf { it.server in connected }
    val task = newTaskOn?.let(known::connection)
    val epicServer = epic?.let { known.connection(it.server) }
    val recapServer = recap?.let { known.connection(it.server) }
    val place = places.lastOrNull { it.server == null || it.server in connected }
    val searchable = task == null && place == null && !inSettings
    DisposableEffect(searchable) {
        onCommandBar(if (searchable) ({ searching = true }) else null)
        onDispose { onCommandBar(null) }
    }
    val twoPanes = Panes.two(LocalWindowInfo.current.containerDpSize)
    val opened = session != null || epicServer != null || recapServer != null
    // Both sides keep their place under the same key in one column and in two.
    val detail: @Composable () -> Unit = {
        when {
            session != null -> {
                val back = {
                    sessions = sessions.dropLast(1)
                    screens.removeState(session)
                }
                BackHandler(onBack = back)
                screens.SaveableStateProvider(session) {
                    // Whatever a session mentions is on the same server.
                    val open = { id: String ->
                        val next = SessionKey(session.server, id)
                        sessions = sessions.takeWhile { it != next } + next
                    }
                    known.connection(session.server)?.let { connection ->
                        SessionScreen(connection, session.session, back, open) { replacement ->
                            back()
                            open(replacement)
                        }
                    }
                }
            }
            epicServer != null ->
                epic?.let { at ->
                    val back = {
                        epic = null
                        screens.removeState(at)
                    }
                    BackHandler(onBack = back)
                    screens.SaveableStateProvider(at) {
                        val open = { id: String -> sessions = listOf(SessionKey(at.server, id)) }
                        if (at.host == null) EpicScreen(epicServer, at.key, back, open) { newTaskOn = at.server }
                        else RemoteEpicScreen(epicServer, at.host, at.key, back, open)
                    }
                }
            recapServer != null -> {
                BackHandler { recap = null }
                recap?.let { RecapScreen(recapServer, it.session) { recap = null } }
            }
        }
    }
    val list: @Composable () -> Unit = {
        screens.SaveableStateProvider("list") {
            HerdScreen(
                known.connections,
                herd,
                notices = {
                    AppUpdateHint(update)
                    notices()
                },
                opened = session.takeIf { twoPanes },
                openedEpic = epic.takeIf { twoPanes && session == null },
                // Beside the list something may be open already.
                onOpen = {
                    sessions = listOf(it)
                    recap = null
                    epic = null
                },
                onRecap = {
                    sessions = emptyList()
                    recap = it
                    epic = null
                },
                onEpic = {
                    sessions = emptyList()
                    recap = null
                    epic = it
                },
                onNew = { newTaskOn = it ?: herd.newTaskServer(known.connections) },
                onSettings = { inSettings = true },
                onRepo = { places = listOf(it) },
                onSearch = { searching = true },
            )
        }
    }
    when {
        // The app icon's menu opens it over anything, and closing it leads back there.
        task != null ->
            key(task) {
                val showHeld = {
                    newTaskOn = null
                    inSettings = false
                    places = emptyList()
                    sessions = emptyList()
                    recap = null
                    epic = null
                    // Above what could start next, whatever repository was picked.
                    herd.pick(HerdLens.Next)
                    herd.pick(repo = null)
                }
                NewTaskScreen(task, known.connections, quickActions, { newTaskOn = it }, { newTaskOn = null }, showHeld) {
                    newTaskOn = null
                    inSettings = false
                    places = emptyList()
                    herd.startedOn(task.profile.id)
                    sessions = listOf(SessionKey(task.profile.id, it))
                }
            }
        place != null -> {
            val back = {
                places = places.dropLast(1)
                screens.removeState(place)
            }
            BackHandler(onBack = back)
            screens.SaveableStateProvider(place) { RepoPlaceScreen(known, place, back) { places = places.takeWhile { at -> at != it } + it } }
        }
        inSettings -> {
            BackHandler { inSettings = false }
            SettingsScreen(known, settings, update, notices, { inSettings = false }, { places = listOf(RepoPlace.Directory) }, onAdd)
        }
        else -> Panes(twoPanes, list, detail.takeIf { opened })
    }
    if (searching && searchable) {
        val state by herd.state.collectAsStateWithLifecycle()
        // Kept while the bar is open: another one would end a recording.
        val speaker = remember { herd.taskServer(known.connections) }
        val showList = {
            // In two columns the list is in sight anyway.
            if (!twoPanes) {
                sessions = emptyList()
                recap = null
                epic = null
            }
        }
        CommandBarSheet(
            state,
            pins,
            CommandAvailability(newTask = true, selected = session),
            speaker?.let(known::connection)?.dictations,
            onRun = { action ->
                searching = false
                when (action) {
                    is CommandAction.Open -> sessions = listOf(action.session)
                    is CommandAction.NextNeedsYou -> sessions = listOf(action.session)
                    is CommandAction.PickRepo -> {
                        herd.find(action.name)
                        showList()
                    }
                    is CommandAction.PickLens -> {
                        herd.pick(action.lens)
                        showList()
                    }
                    CommandAction.NewTask -> newTaskOn = herd.newTaskServer(known.connections)
                    CommandAction.ManageServers -> inSettings = true
                    // Only a server's own sessions can be shelved. The open screen says what became of it.
                    is CommandAction.Shelve ->
                        known.connection(action.session.server)?.actions?.of(action.session.session, null)?.choose(SessionAction.Shelve)
                }
            },
            onDismiss = { searching = false },
        )
    }
}

@Composable
private fun RepoPlaceScreen(known: ServersState, place: RepoPlace, onBack: () -> Unit, onOpen: (RepoPlace) -> Unit) {
    val connection = place.server?.let(known::connection)
    when (place) {
        RepoPlace.Directory -> RepoDirectoryScreen(known.connections, onBack, onOpen)
        is RepoPlace.Settings -> connection?.let { RepoSettingsScreen(it, place.path, onBack, onOpen) }
        is RepoPlace.Rules -> connection?.let { RepoRulesScreen(it, place.slug, onBack) }
        is RepoPlace.Local -> connection?.let { LocalRepoScreen(it, place.path, onBack) }
    }
}
