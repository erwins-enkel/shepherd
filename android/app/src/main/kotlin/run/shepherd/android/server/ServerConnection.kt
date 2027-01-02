package run.shepherd.android.server

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import run.shepherd.android.actions.ServerActions
import run.shepherd.android.api.models.AuthenticatedIdentity
import run.shepherd.android.chat.ChatStore
import run.shepherd.android.chat.SessionChats
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.dictation.Dictations
import run.shepherd.android.dictation.VoicePhone
import run.shepherd.android.epics.ServerEpics
import run.shepherd.android.grants.ServerGrants
import run.shepherd.android.latency.LatencyRecorder
import run.shepherd.android.latency.ServerLatency
import run.shepherd.android.latency.timing
import run.shepherd.android.machines.WaitingTasks
import run.shepherd.android.plan.ServerPlans
import run.shepherd.android.prompts.ServerPrompts
import run.shepherd.android.push.PushDesk
import run.shepherd.android.push.PushPhone
import run.shepherd.android.push.PushRegistration
import run.shepherd.android.push.PushStore
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.repo.RepoDefaults
import run.shepherd.android.repo.ServerRepos
import run.shepherd.android.steers.ServerSteers
import run.shepherd.android.task.DraftStore
import run.shepherd.android.task.NewTask
import run.shepherd.android.updates.RunnerUpdates
import run.shepherd.android.updates.ServerUpdate
import run.shepherd.android.usage.ServerUsage

/** What the app knows about a server it is signed in to. */
sealed interface ServerState {
    data object Checking : ServerState

    /** The server accepts the token. */
    data class Reachable(val version: String) : ServerState

    data class Failed(val problem: ServerProblem) : ServerState

    /** The server no longer accepts the token. */
    data object SignInExpired : ServerState
}

/**
 * The one signed-in connection to one server. Everything known about that server belongs here, not
 * to the app, so that several servers can sit side by side. [close] ends all its work.
 */
class ServerConnection(
    profile: ServerProfile,
    internal val credential: StoredCredential,
    http: OkHttpClient,
    chatStore: ChatStore,
    draftStore: DraftStore,
    phone: PushPhone,
    pushStore: PushStore,
    voice: VoicePhone,
    desk: PushDesk = PushDesk(phone, pushStore),
    onIdentified: suspend (Identity) -> Unit = {},
    dispatcher: CoroutineDispatcher = Dispatchers.Default,
) {
    /** Snapshot state, since only its name ever changes and every screen shows it. */
    var profile by mutableStateOf(profile)
        private set

    internal fun rename(name: String) {
        profile = profile.called(name)
    }

    internal val scope = CoroutineScope(SupervisorJob() + dispatcher)

    /** With a queue of its own: OkHttp runs only so many calls at once, and a server that hangs would hold up the others. */
    private val signedIn = http.newBuilder().dispatcher(Dispatcher()).build().signedIn(credential)
    private val timings = LatencyRecorder()

    /** The only client whose requests are timed: the others carry work that takes its time. */
    private val api = shepherdApi(profile.baseUrl, signedIn.newBuilder().addInterceptor(timing(timings)).build())

    /** For what goes through to a connected machine, which may hang while the server itself answers. */
    private val toMachines = signedIn.newBuilder().dispatcher(Dispatcher()).build()
    private val mutableState = MutableStateFlow<ServerState>(ServerState.Checking)
    private var check: Job? = null
    val state: StateFlow<ServerState> = mutableState.asStateFlow()

    /** Its session list. Stays empty until [follow]. */
    val feed = SessionFeed(api, shepherdApi(profile.baseUrl, toMachines), EventStream(profile.baseUrl, signedIn), scope) { signInExpired() }

    /** For requests that must not be repeated. */
    private val once = shepherdApi(profile.baseUrl, signedIn.sendingOnce(REPLY_LIMIT))

    /** For those that start or end an agent. */
    private val slow = shepherdApi(profile.baseUrl, signedIn.sendingOnce(CREATE_LIMIT))

    private val uploads = shepherdApi(profile.baseUrl, signedIn.forUploads())

    val sessions = SessionApi(api, once, uploads) { signInExpired() }

    private val actionApi = ActionApi(api, once, slow) { signInExpired() }

    private val planApi = PlanApi(api, once) { signInExpired() }

    /** What a connected machine is asked through this server. The server refuses if a session isn't there any more. */
    private inner class Passing(host: String) {
        private val http = toMachines.expecting(host)
        private val api = shepherdApi(profile.baseUrl, http)
        private val once = shepherdApi(profile.baseUrl, http.sendingOnce(REPLY_LIMIT))
        val sessions = SessionApi(api, once, shepherdApi(profile.baseUrl, http.forUploads())) { signInExpired() }
        val actions = ActionApi(api, once, shepherdApi(profile.baseUrl, http.sendingOnce(CREATE_LIMIT)), host) { signInExpired() }
        val plans = PlanApi(api, once, host) { signInExpired() }
    }

    private val passing = ConcurrentHashMap<String, Passing>()

    /** For the sessions of the machine [host]; null is the server itself. */
    fun sessionsOn(host: String?): SessionApi = on(host)?.sessions ?: sessions

    internal fun actionsOn(host: String?): ActionServer = on(host)?.actions ?: actionApi

    internal fun plansOn(host: String?): PlanServer = on(host)?.plans ?: planApi

    private fun on(host: String?): Passing? = host?.let { passing.getOrPut(it) { Passing(it) } }

    val identity = ServerIdentity(api, profile.identity, onIdentified)

    val push = PushRegistration(profile.id, api, phone, pushStore, scope, desk = desk, identity = identity.state) { signInExpired() }

    private val mainScope by lazy { CoroutineScope(scope.coroutineContext + Dispatchers.Main.immediate) }

    /** Used from the main thread only. */
    val chats by lazy {
        SessionChats(
            server = profile.id,
            api = ::sessionsOn,
            store = chatStore,
            listed = {
                val known = feed.state.first { it.live }
                (listOf(known.herd) + known.machines.values.map { it.herd }).flatMap { herd -> herd.sessions.map { it.id } }
            },
            scope = mainScope,
            io = Dispatchers.IO,
        )
    }

    /** Used from the main thread only. */
    val steers by lazy { ServerSteers(SteerApi(api, once) { signInExpired() }, mainScope) { UUID.randomUUID().toString() } }

    private val machineApi = MachineApi(api, once, slow) { signInExpired() }

    /** Used from the main thread only. */
    val waiting by lazy {
        WaitingTasks(machineApi, feed.state.map { it.herd.settledDispatch }, feed::rereadDispatches, list = feed::add, scope = mainScope)
    }

    /** The task being written. Used from the main thread only. */
    val newTask by lazy {
        NewTask(
            server =
                TaskApi(api, slow, uploads) { signInExpired() },
            machines = machineApi,
            shapes = ShapeApi(api, once, slow) { signInExpired() },
            speeds = speeds,
            saved = draftStore.load(profile.id),
            save = { draftStore.save(profile.id, it) },
            saveDurably = { withContext(Dispatchers.IO) { draftStore.save(profile.id, it, durable = true) } },
            files = draftStore.files(profile.id),
            sessions = { feed.state.value.herd.sessions },
            list = feed::add,
            spawns = feed.spawns,
            scope = mainScope,
            io = Dispatchers.IO,
            now = System::currentTimeMillis,
            newId = { UUID.randomUUID().toString() },
            instance = { identity.state.value?.instance },
        )
    }

    /** Used from the main thread only. */
    val dictations by lazy {
        Dictations(voice, VoiceApi(api, shepherdApi(profile.baseUrl, signedIn.sendingOnce(TRANSCRIBE_LIMIT))) { signInExpired() }, mainScope)
    }

    /** Used from the main thread only. */
    val prompts by lazy { ServerPrompts(::sessionsOn, mainScope) }

    /** Used from the main thread only. */
    val grants by lazy {
        ServerGrants(::sessionsOn, repos = { reading { read { api.listRepos() } }.repos }, { feed.state.value }, feed::refresh, mainScope)
    }

    val speeds = SpeedApi(api, once) { signInExpired() }

    /** Used from the main thread only. */
    val usage by lazy {
        ServerUsage({ reading { read { api.getUsageLimits() } }.limits }, feed.state.map { it.live }, feed.serverFrames, mainScope)
    }

    /** Used from the main thread only. */
    val latency by lazy {
        val probe: suspend () -> Unit = {
            reading<AuthenticatedIdentity> { read { api.getAuthenticatedIdentity() } }
        }
        ServerLatency(timings, probe, System::currentTimeMillis)
    }

    private val updateApi = UpdateApi(api, once) { signInExpired() }

    /** Used from the main thread only. */
    val update by lazy {
        ServerUpdate(updateApi, feed.state.map { it.live }, mainScope, System::currentTimeMillis) {
            feed.refresh()
            check()
        }
    }

    /** Used from the main thread only. */
    val runners by lazy { RunnerUpdates(updateApi, feed.state.map { it.live }, feed.serverFrames, mainScope) }

    /** @throws ServerProblemException */
    private suspend fun <T> reading(request: suspend () -> T): T =
        try {
            request()
        } catch (_: SignInExpiredException) {
            signInExpired()
            throw ServerProblemException(ServerProblem.NotShepherd)
        }

    /** Used from the main thread only. */
    val plans by lazy { ServerPlans(::plansOn, ::sessionsOn, feed, mainScope) }

    /** Used from the main thread only. */
    val repos by lazy { ServerRepos(RepoApi(api, once) { signInExpired() }, mainScope, defaults::learn, System::currentTimeMillis) }

    /** What the repositories decide for the sessions in the list. */
    val defaults = RepoDefaults(RepoApi(api, once) { signInExpired() }::config, feed.state, scope)

    /** Used from the main thread only. */
    val actions by lazy {
        ServerActions(
            ::actionsOn,
            machineApi,
            feed,
            { this.profile.name },
            mainScope,
            System::currentTimeMillis,
            newId = { UUID.randomUUID().toString() },
            steer = { id, host, text -> sessionsOn(host).reply(id, text, resume = false) },
            readGit = { id, host -> sessionsOn(host).git(id) },
            held = { waiting.feedback = it },
        )
    }

    /** Used from the main thread only. */
    val queues by lazy {
        ServerQueues(
            QueueApi(api, once, slow, actionApi) { signInExpired() },
            feed.state.map { it.live },
            feed.news,
            list = feed::add,
            scope = mainScope,
            usage = usage.state.map { it.limits },
        )
    }

    /** Used from the main thread only. */
    val epics by lazy {
        ServerEpics(
            EpicApi(api, once, slow) { signInExpired() },
            feed.state,
            feed.news,
            reread = feed::rereadEpics,
            scope = mainScope,
            now = System::currentTimeMillis,
        )
    }

    /** Where the web app shows a session. */
    fun webAddress(session: String): String =
        profile.baseUrl.newBuilder().addQueryParameter("session", session).build().toString()

    /** Keeps the session list current and the push registration alive while the app is visible. */
    fun follow(phase: StateFlow<AppPhase>) {
        feed.follow(phase)
        defaults.follow()
        scope.launch {
            // A check that failed before the network was up is out of date once the list gets through.
            feed.state.map { it.live }.distinctUntilChanged().collectLatest { live ->
                if (live && state.first { it != ServerState.Checking } is ServerState.Failed) check()
            }
        }
        scope.launch { identity.follow(state.map { it is ServerState.Reachable }) }
        push.follow(phase.map { it != AppPhase.Background }, state.map { it is ServerState.Reachable })
    }

    /** For a disconnected server: only what it was told about push stays true while the app is visible. */
    fun followParked(phase: StateFlow<AppPhase>) = push.followParked(phase.map { it != AppPhase.Background })

    @Synchronized
    private fun signInExpired() {
        check?.cancel()
        mutableState.value = ServerState.SignInExpired
    }

    /** Asks the server whether the token still counts and which version it runs. */
    @Synchronized
    fun check(): Job {
        check?.cancel()
        mutableState.value = ServerState.Checking
        return scope
            .launch {
                mutableState.value =
                    try {
                        ask()
                    } catch (e: ServerProblemException) {
                        ServerState.Failed(e.problem)
                    }
            }
            .also { check = it }
    }

    private suspend fun ask(): ServerState {
        val me = answer { api.getAuthenticatedIdentity() }
        // Only a Shepherd's own refusal costs the sign-in, not that of something in between.
        if (me.code() == 401 && me.shepherdError() != null) return ServerState.SignInExpired
        val health = if (me.body()?.authenticated == true) answer { api.getHealth() }.body() else null
        return if (health == null || !health.ok || health.version.isBlank()) ServerState.Failed(ServerProblem.NotShepherd)
        else ServerState.Reachable(health.version)
    }

    fun close() = scope.cancel()
}
