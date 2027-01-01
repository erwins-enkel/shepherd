package run.shepherd.android.server

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.async
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import run.shepherd.android.chat.ChatStore
import run.shepherd.android.dictation.VoicePhone
import run.shepherd.android.push.PushDesk
import run.shepherd.android.push.PushPhone
import run.shepherd.android.push.PushStore
import run.shepherd.android.task.DraftStore

/** Something about a server that the operator must hear. */
sealed interface ServersNotice {
    /** The server stopped accepting the saved token. */
    data object SignInExpired : ServersNotice

    /** Something is saved on this phone, but it can't be read. */
    data object SignInUnreadable : ServersNotice

    /** The token is gone from this phone, but it may still work. */
    data class NotRevoked(val reason: SignInProblem) : ServersNotice

    /** Removed without revoking the token, which couldn't be read. */
    data object NeverRevoked : ServersNotice

    /** Signed in again, but the token from before may still work. */
    data class OldNotRevoked(val reason: SignInProblem) : ServersNotice
}

/** [server] is null when it is about the saved list as a whole. It may be one that was just removed. */
data class ServerNotice(val server: ServerProfile?, val what: ServersNotice)

data class ServersState(
    /** False until the saved servers were read. */
    val restored: Boolean = false,
    /** Every known server, signed in or not, in the order they were added. */
    val profiles: List<ServerProfile> = emptyList(),
    /** The signed-in ones in the list, in the order of [profiles]. */
    val connections: List<ServerConnection> = emptyList(),
    /** The signed-in ones the operator disconnected. They only take notifications. */
    val parked: List<ServerConnection> = emptyList(),
    /** Those whose saved sign-in can't be read. */
    val unreadable: Set<UUID> = emptySet(),
    /** At most one per server. */
    val notices: List<ServerNotice> = emptyList(),
    val removing: Set<UUID> = emptySet(),
) {
    /** The connected server [id]. */
    fun connection(id: UUID): ServerConnection? = connections.firstOrNull { it.profile.id == id }

    internal fun signedIn(id: UUID): ServerConnection? = connection(id) ?: parked.firstOrNull { it.profile.id == id }

    internal fun with(server: ServerProfile?, what: ServersNotice?): ServersState {
        val others = notices.filter { it.server?.id != server?.id }
        return copy(notices = if (what == null) others else others + ServerNotice(server, what))
    }

    internal fun without(connection: ServerConnection) =
        copy(connections = connections - connection, parked = parked - connection)

    /** [connection] in its place, for whatever was there of the same server. */
    internal fun with(connection: ServerConnection): ServersState {
        val id = connection.profile.id
        val order = profiles.map { it.id }
        val others = { all: List<ServerConnection> -> all.filter { it.profile.id != id } }
        return if (connection.profile.connected)
            copy(connections = (others(connections) + connection).sortedBy { order.indexOf(it.profile.id) }, parked = others(parked))
        else copy(connections = others(connections), parked = others(parked) + connection)
    }
}

/**
 * The servers this app knows and the connections to them (`IOSServerHub.swift`).
 *
 * Changes run in [scope], which outlives every screen: leaving one can't strand a token that the
 * server just handed out. Those about one address run one after the other. Those about different
 * ones don't wait for each other, since a server may take long to answer or never do.
 */
class Servers(
    private val profiles: ProfileStore,
    private val credentials: CredentialStore,
    private val chats: ChatStore,
    private val drafts: DraftStore,
    private val phone: PushPhone,
    private val pushes: PushStore,
    private val voice: VoicePhone,
    private val signIn: SignIn,
    private val http: OkHttpClient,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val phase: StateFlow<AppPhase> = MutableStateFlow(AppPhase.Background),
) {
    private val mutableState = MutableStateFlow(ServersState())
    private val changes = ConcurrentHashMap<HttpUrl, Mutex>()

    private val desk = PushDesk(phone, pushes)

    /** Held while the saved list changes, never during a request. */
    private val saving = Mutex()
    val state: StateFlow<ServersState> = mutableState.asStateFlow()

    init {
        scope.launch { restore() }
    }

    private suspend fun restore() {
        val restored =
            withContext(io) {
                try {
                    profiles.load()
                } catch (_: StorageException) {
                    return@withContext ServersState().with(null, ServersNotice.SignInUnreadable)
                }
                    .let { known ->
                        known.fold(ServersState(profiles = known)) { state, profile ->
                            try {
                                credentials.load(profile.id)?.let { state.with(open(profile, it)) } ?: state
                            } catch (_: StorageException) {
                                // Its notifications can't be shown either, so another server may pass them on.
                                desk.sends(profile.id, null)
                                state.with(profile, ServersNotice.SignInUnreadable).copy(unreadable = state.unreadable + profile.id)
                            }
                        }
                    }
            }
        mutableState.value = restored.copy(restored = true)
    }

    /** Null when signed in, otherwise why not. */
    suspend fun signIn(baseUrl: HttpUrl, password: String): SignInProblem? =
        add(baseUrl) { store -> signIn.login(baseUrl, password, store) }

    /** Null when signed in, otherwise why not. */
    suspend fun pair(link: PairingLink): SignInProblem? = add(link.baseUrl) { store -> signIn.pair(link, store) }

    private suspend fun add(
        baseUrl: HttpUrl,
        exchange: suspend (store: suspend (StoredCredential) -> Unit) -> Unit,
    ): SignInProblem? = change(baseUrl) {
        val before = state.first { it.restored }
        val known = before.profiles.firstOrNull { it.baseUrl == baseUrl }
        known?.let { before.connection(it.id) }?.let {
            return@change SignInProblem.AlreadyConnected(it.profile.name)
        }
        val parked = known?.let { before.signedIn(it.id) }
        val profile = (known ?: ServerProfile(baseUrl)).copy(connected = true)
        var minted: StoredCredential? = null
        try {
            exchange { credential ->
                store(profile, credential, parked?.credential)
                minted = credential
            }
        } catch (e: SignInException) {
            return@change e.problem
        }
        // First, since the server may drop what belongs to the old token.
        val left = parked?.let { signIn.revoke(baseUrl, it.credential) }
        parked?.close()
        val connection = open(profile, checkNotNull(minted))
        mutableState.update { it.with(connection).with(profile, left?.let(ServersNotice::OldNotRevoked)).with(null, null).copy(unreadable = it.unreadable - profile.id) }
        null
    }

    /** @throws StorageException, and then everything is as it was */
    private suspend fun store(profile: ServerProfile, credential: StoredCredential, old: StoredCredential?) =
        saving.withLock {
            val all = state.value.profiles
            val listed = if (all.any { it.id == profile.id }) all.map { if (it.id == profile.id) profile else it } else all + profile
            withContext(io) {
                credentials.save(profile.id, credential)
                try {
                    profiles.save(listed)
                } catch (e: StorageException) {
                    if (old == null) credentials.delete(profile.id) else credentials.save(profile.id, old)
                    throw e
                }
            }
            mutableState.update { it.copy(profiles = listed) }
        }

    /** Saves the changed list. False when the phone refused, and nothing changed. */
    private suspend fun rewrite(change: (List<ServerProfile>) -> List<ServerProfile>): Boolean =
        saving.withLock {
            val listed = change(state.value.profiles)
            try {
                withContext(io) { profiles.save(listed) }
            } catch (_: StorageException) {
                return@withLock false
            }
            mutableState.update { it.copy(profiles = listed) }
            true
        }

    /**
     * Takes a server out of the list. It stays signed in, its chats and drafts stay, and its
     * notifications go on. Null when that is saved, otherwise why not.
     */
    suspend fun disconnect(id: UUID): SignInProblem? = move(id, connected = false)

    /** Takes a disconnected server back into the list. */
    suspend fun connect(id: UUID): SignInProblem? = move(id, connected = true)

    /** Blank goes back to the name from its address. Null when that is saved, otherwise why not. */
    suspend fun rename(id: UUID, name: String): SignInProblem? {
        val address = state.first { it.restored }.profiles.firstOrNull { it.id == id }?.baseUrl ?: return null
        return change(address) {
            if (!rewrite { all -> all.map { if (it.id == id) it.called(name) else it } }) return@change SignInProblem.NotStored
            state.value.signedIn(id)?.rename(name)
            null
        }
    }

    private suspend fun move(id: UUID, connected: Boolean): SignInProblem? {
        val address = state.first { it.restored }.profiles.firstOrNull { it.id == id }?.baseUrl ?: return null
        return change(address) {
            val before = state.value.signedIn(id)?.takeIf { it.profile.connected != connected } ?: return@change null
            if (!rewrite { all -> all.map { if (it.id == id) it.copy(connected = connected) else it } })
                return@change SignInProblem.NotStored
            before.close()
            val profile = state.value.profiles.first { it.id == id }
            val after = open(profile, before.credential)
            mutableState.update { it.with(after) }
            null
        }
    }

    /**
     * Revokes the token and deletes everything about the server here. It is gone even if the server
     * doesn't confirm; a notice then says so. Returns a problem only when the phone couldn't let go
     * of it, in which case it stays.
     */
    suspend fun remove(id: UUID): SignInProblem? {
        val profile = state.first { it.restored }.profiles.firstOrNull { it.id == id } ?: return null
        // Said at once: a sign-in to this address that is under way is waited for.
        mutableState.update { it.copy(removing = it.removing + id) }
        return change(profile.baseUrl) {
            try {
                delete(profile)
            } finally {
                mutableState.update { it.copy(removing = it.removing - id) }
            }
        }
    }

    private suspend fun delete(profile: ServerProfile): SignInProblem? {
        val connection = state.value.signedIn(profile.id)
        // While the token still works.
        connection?.push?.leave()
        val problem = connection?.let { signIn.revoke(profile.baseUrl, it.credential) }
        if (!forget(profile.id) && (connection == null || problem != null)) {
            connection?.push?.stay()
            return SignInProblem.NotStored
        }
        // A revoked token that couldn't be deleted is of no use to anyone.
        val gone = rewrite { all -> all.filter { it.id != profile.id } }
        val left = if (profile.id in state.value.unreadable) ServersNotice.NeverRevoked else problem?.let(ServersNotice::NotRevoked)
        mutableState.update { it.with(profile, left).copy(unreadable = it.unreadable - profile.id) }
        if (connection != null) end(connection) else desk.forget(profile.id)
        chats.forget(profile.id)
        drafts.forget(profile.id)
        return if (gone) null else SignInProblem.NotStored
    }

    fun dismiss(notice: ServerNotice) = mutableState.update { it.copy(notices = it.notices - notice) }

    private fun open(profile: ServerProfile, credential: StoredCredential): ServerConnection {
        val connection = ServerConnection(profile, credential, http, chats, drafts, phone, pushes, voice, desk, { identified(profile.id, it) })
        if (profile.connected) {
            connection.check()
            connection.follow(phase)
        } else connection.followParked(phase)
        connection.scope.launch {
            connection.state.first { it == ServerState.SignInExpired }
            // In the outer scope: ending the connection ends this one.
            scope.launch {
                change(profile.baseUrl) {
                    if (state.first { it.restored }.signedIn(profile.id) === connection) {
                        // A dead token that can't be deleted is refused again at the next start.
                        forget(profile.id)
                        // Said before it leaves the list, so that it never just vanishes.
                        mutableState.update { it.with(connection.profile, ServersNotice.SignInExpired) }
                        end(connection)
                    }
                }
            }
        }
        return connection
    }

    /** Where that can't be saved, it is asked for again after the next start. */
    private suspend fun identified(id: UUID, identity: Identity) {
        if (state.value.profiles.any { it.id == id && it.identity != identity })
            rewrite { all -> all.map { if (it.id == id) it.copy(identity = identity) else it } }
    }

    /** The connection to the server of a push message, also to a disconnected one. Null when signed out there. */
    suspend fun signedIn(profile: UUID): ServerConnection? = state.first { it.restored }.signedIn(profile)

    private suspend fun forget(profile: UUID): Boolean =
        withContext(io) {
            try {
                credentials.delete(profile)
                true
            } catch (_: StorageException) {
                false
            }
        }

    /** The profile stays, so its address needn't be typed again. */
    private fun end(connection: ServerConnection) {
        connection.close()
        connection.push.end()
        mutableState.update { it.without(connection) }
    }

    private suspend fun <T> change(address: HttpUrl, block: suspend () -> T): T =
        scope.async { changes.getOrPut(address, ::Mutex).withLock { block() } }.await()
}
