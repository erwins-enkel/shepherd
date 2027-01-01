package run.shepherd.android.push

import java.util.UUID
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.PushCategories
import run.shepherd.android.api.models.PushEndpointRequest
import run.shepherd.android.api.models.PushPrefsRequest
import run.shepherd.android.api.models.PushSubscriptionKeys
import run.shepherd.android.api.models.PushSubscriptionRequest
import run.shepherd.android.server.Identity
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SignInExpiredException
import run.shepherd.android.server.answer
import run.shepherd.android.server.read
import run.shepherd.android.server.shepherdError

sealed interface PushProblem {
    /** Google's service on the phone gave no address. */
    data object NoAddress : PushProblem

    data class Server(val problem: ServerProblem) : PushProblem
}

sealed interface PushState {
    data object Registering : PushState

    data object NoGoogleServices : PushState

    /** Android doesn't let the app show notifications. */
    data object Blocked : PushState

    /** The server has no usable push key. */
    data object ServerWithoutPush : PushState

    /** [problem]: why the last choice of categories wasn't saved. */
    data class Active(
        val categories: PushCategories,
        val saving: Boolean = false,
        val problem: ServerProblem? = null,
    ) : PushState

    data class Failed(val problem: PushProblem) : PushState
}

/**
 * This phone's push registration with one server, as `IOSPushRegistration.swift`, but over Web Push:
 * the server encrypts for this phone and Google only passes it on.
 */
class PushRegistration(
    private val server: UUID,
    private val api: DefaultApi,
    private val phone: PushPhone,
    private val store: PushStore,
    private val scope: CoroutineScope,
    private val addressLimit: Duration = 20.seconds,
    private val desk: PushDesk = PushDesk(phone, store),
    private val identity: StateFlow<Identity?> = MutableStateFlow(null),
    private val onSignInExpired: () -> Unit,
) {
    /** [relay] is null when the server can't or hasn't said that it can: an older one takes no such fields. */
    private data class Registered(val endpoint: String, val language: String, val relay: PushRelay?)

    private val mutableState = MutableStateFlow<PushState>(PushState.Registering)
    val state: StateFlow<PushState> = mutableState.asStateFlow()

    private val mutableRelays = MutableStateFlow(store.relays(server))

    /** Whether notifications of its connected machines come through this server. */
    val relays: StateFlow<Boolean> = mutableRelays.asStateFlow()

    private val work = SupervisorJob(scope.coroutineContext.job)
    private val oneAtATime = Mutex()
    private val lock = Any()

    // Guarded by [lock].
    private var refreshing: Job? = null
    private var waiting: CompletableDeferred<PushAddress?>? = null
    private var registered: Registered? = null
    private var leaving = false

    /** Registers whenever the app comes to the screen and the server answers, never from the background. */
    fun follow(visible: Flow<Boolean>, reachable: Flow<Boolean>) {
        scope.launch {
            combine(visible, reachable, ::Pair).distinctUntilChanged().collect { (visible, reachable) ->
                if (!visible) return@collect
                val obstacle = obstacle()
                when {
                    obstacle != null -> mutableState.value = obstacle
                    reachable -> refresh()
                    state.value == PushState.Blocked -> mutableState.value = PushState.Registering
                }
            }
        }
        scope.launch {
            // Who the servers are, or that another one sends itself, may turn out after this one registered.
            combine(visible, reachable, identity, desk.direct) { visible, reachable, _, _ -> visible && reachable }.collect { if (it) renew() }
        }
    }

    /**
     * For a disconnected server, which still sends. It is registered again only when what it was told
     * about the other servers no longer holds, since their notifications would be lost otherwise.
     */
    fun followParked(visible: Flow<Boolean>) {
        scope.launch {
            combine(visible, desk.direct) { visible, _ -> visible }.collectLatest { if (it) keepTold() }
        }
    }

    private suspend fun keepTold() {
        var pause = 2.seconds
        while (isOutdated()) {
            refresh()
            synchronized(lock) { refreshing }?.join()
            // Anything else isn't solved by trying again.
            if (state.value !is PushState.Active && state.value !is PushState.Failed) return
            if (!isOutdated()) return
            delay(pause)
            pause = (pause * 2).coerceAtMost(60.seconds)
        }
    }

    /** One that never had this phone has nothing to correct. */
    private fun isOutdated() = store.endpoints(server).isNotEmpty() && relay() != store.told(server)

    private fun relay(): PushRelay? =
        identity.value?.takeIf { it.relaysPush == true }?.let { PushRelay(store.relays(server), desk.coveredFor(server, it.instance)) }

    /** Registers again if the server was told something else than what holds now. */
    private suspend fun renew() {
        synchronized(lock) { refreshing }?.join()
        val current = synchronized(lock) { registered } ?: return
        identity.value?.let { desk.sends(server, it.instance) }
        if (current.relay != relay()) refresh()
    }

    fun setRelays(on: Boolean) {
        store.saveRelays(server, on)
        mutableRelays.value = on
        scope.launch(work) { renew() }
    }

    private fun obstacle(): PushState? =
        when {
            !phone.hasGoogleServices -> PushState.NoGoogleServices
            !phone.canNotify -> PushState.Blocked
            else -> null
        }

    /** Only reads the categories again when the registration still holds. */
    fun refresh() {
        synchronized(lock) {
            if (leaving || refreshing?.isActive == true) return
            refreshing = scope.launch(work) { oneAtATime.withLock { guarded { register() } } }
        }
    }

    private suspend fun register() {
        obstacle()?.let {
            mutableState.value = it
            return
        }
        val language = phone.language
        if (state.value is PushState.Active) {
            val current = synchronized(lock) { registered }
            if (current != null && current.language == language && current.relay == relay()) return readCategories(current.endpoint)
        } else mutableState.value = PushState.Registering
        val key = read { api.getPushKey() }.publicKey
        val answer = CompletableDeferred<PushAddress?>()
        synchronized(lock) { waiting = answer }
        val address =
            try {
                if (key == null || !phone.register(server, key)) {
                    // What it was told no longer counts, or [renew] would put it back.
                    synchronized(lock) { registered = null }
                    desk.sends(server, null)
                    mutableState.value = PushState.ServerWithoutPush
                    return
                }
                withTimeoutOrNull(addressLimit) { answer.await() }
            } finally {
                // An address that comes later is taken by [arrived] itself.
                synchronized(lock) { waiting = null }
            }
        if (address == null) mutableState.value = PushState.Failed(PushProblem.NoAddress) else subscribe(address, language)
    }

    private suspend fun subscribe(address: PushAddress, language: String) {
        val before = store.endpoints(server)
        val older = before - address.endpoint
        // The server keeps the choice per endpoint, and a new one starts with everything on. More than one
        // endpoint means that a move was cut short; what was saved when it began still counts then.
        val kept = before.singleOrNull()?.let { knownCategories(it) }
        val choice = kept ?: store.categories(server)
        store.save(server, choice)
        // Saved first: signing out must also find an endpoint whose answer got lost.
        store.save(server, older + address.endpoint)
        val keys = PushSubscriptionKeys(p256dh = address.publicKey, auth = address.auth)
        val relay = relay()
        // Until it confirms, what it knows isn't certain.
        store.saveTold(server, null)
        read {
            api.subscribePush(
                PushSubscriptionRequest(
                    address.endpoint,
                    keys,
                    locale = language,
                    coveredInstances = relay?.covered,
                    relayRemote = relay?.on,
                )
            )
        }
        if (choice != null && (kept == null || address.endpoint !in before) && !post(address.endpoint, choice))
            throw ServerProblemException(ServerProblem.NotShepherd)
        synchronized(lock) { registered = Registered(address.endpoint, language, relay) }
        store.saveTold(server, relay)
        identity.value?.let { desk.sends(server, it.instance) }
        for (endpoint in older) {
            read { api.unsubscribePush(PushEndpointRequest(endpoint)) }
            store.save(server, store.endpoints(server) - endpoint)
        }
        readCategories(address.endpoint)
    }

    /** The choice for [endpoint], or null when the server doesn't know it: reading alone answers "all on" then. */
    private suspend fun knownCategories(endpoint: String): PushCategories? {
        val categories = read { api.getPushPrefs(endpoint) }.categories
        return categories.takeIf { post(endpoint, it) }
    }

    /** They can also be changed in the web's device list. */
    private suspend fun readCategories(endpoint: String) {
        val categories = read { api.getPushPrefs(endpoint) }.categories
        store.save(server, categories)
        // A choice being saved stays on the screen.
        mutableState.update { if (it is PushState.Active && it.saving) it else PushState.Active(categories) }
    }

    private suspend fun guarded(block: suspend () -> Unit) {
        try {
            block()
        } catch (e: ServerProblemException) {
            mutableState.value = PushState.Failed(PushProblem.Server(e.problem))
        } catch (_: SignInExpiredException) {
            onSignInExpired()
        }
    }

    /** Google handed out an address, asked for or not. */
    fun arrived(address: PushAddress) {
        synchronized(lock) {
            if (waiting?.complete(address) == true || leaving) return
            scope.launch(work) {
                oneAtATime.withLock {
                    // The store doesn't count: it outlives the app, and the server may have lost what it names.
                    val holds = state.value is PushState.Active && synchronized(lock) { registered }?.endpoint == address.endpoint
                    if (!holds) guarded { subscribe(address, phone.language) }
                }
            }
        }
    }

    /** Google gave no address. */
    fun refused() {
        synchronized(lock) { waiting }?.complete(null)
    }

    /** Shown at once and taken back if the server doesn't save it. */
    fun setCategories(categories: PushCategories) {
        val before = state.value as? PushState.Active ?: return
        if (before.saving) return
        mutableState.value = PushState.Active(categories, saving = true)
        scope.launch(work) {
            oneAtATime.withLock {
                guarded {
                    try {
                        if (save(categories)) return@guarded
                    } catch (e: ServerProblemException) {
                        mutableState.value = before.copy(problem = e.problem)
                        return@guarded
                    }
                    // The server dropped this phone. Register again, then the choice has a place.
                    synchronized(lock) { registered = null }
                    register()
                    if (state.value is PushState.Active && !save(categories))
                        throw ServerProblemException(ServerProblem.NotShepherd)
                }
            }
        }
    }

    /** False when the server doesn't know this phone. */
    private suspend fun save(categories: PushCategories): Boolean {
        val endpoint = synchronized(lock) { registered }?.endpoint ?: return false
        if (!post(endpoint, categories)) return false
        store.save(server, categories)
        mutableState.value = PushState.Active(categories)
        return true
    }

    private suspend fun post(endpoint: String, categories: PushCategories): Boolean {
        val response = answer { api.setPushPrefs(PushPrefsRequest(endpoint, categories)) }
        if (response.code() == 404 && response.shepherdError() != null) return false
        read { response }
        return true
    }

    /** Shows [note] unless the operator is signing out or [PushDesk] knows better. */
    fun show(note: PushNote) {
        synchronized(lock) { if (!leaving) desk.show(server, note) }
    }

    /** [session] is on the screen. [instance]: whose it is, once that is known. */
    fun opened(session: String, instance: String? = null) = desk.opened(server, instance, session)

    fun closed(session: String) = desk.closed(session)

    /** Before the token is revoked: the server forgets this phone. */
    suspend fun leave() {
        synchronized(lock) { leaving = true }
        for (job in work.children.toList()) job.cancelAndJoin()
        withTimeoutOrNull(LEAVE_LIMIT) {
            for (endpoint in store.endpoints(server)) {
                try {
                    read { api.unsubscribePush(PushEndpointRequest(endpoint)) }
                } catch (_: ServerProblemException) {
                    // [end] kills the endpoint at Google, and the server drops it with the next message.
                } catch (_: SignInExpiredException) {
                    // The same.
                }
            }
        }
    }

    /** Signing out failed, so the phone registers again. */
    fun stay() {
        synchronized(lock) {
            leaving = false
            registered = null
            // A choice whose saving was cut short must not keep the switches locked.
            mutableState.value = PushState.Registering
        }
        refresh()
    }

    /** Signed out: nothing is shown any more, with or without a word from the server. */
    fun end() {
        synchronized(lock) {
            leaving = true
            registered = null
            desk.forget(server)
        }
    }

    private companion object {
        val LEAVE_LIMIT = 5.seconds
    }
}
