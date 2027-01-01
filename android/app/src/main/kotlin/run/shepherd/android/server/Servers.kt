package run.shepherd.android.server

import java.util.UUID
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
import run.shepherd.android.push.PushPhone
import run.shepherd.android.push.PushStore
import run.shepherd.android.task.DraftStore

/** Something the operator must hear although they are signed out. */
sealed interface ServersNotice {
    /** The server stopped accepting the saved token. */
    data object SignInExpired : ServersNotice

    /** Something is saved on this phone, but it can't be read. */
    data object SignInUnreadable : ServersNotice

    /** Signed out here, but the token may still work. */
    data class NotRevoked(val reason: SignInProblem) : ServersNotice
}

data class ServersState(
    /** False until the saved servers were read. */
    val restored: Boolean = false,
    /** Every known server, signed in or not. */
    val profiles: List<ServerProfile> = emptyList(),
    /** The signed-in ones. */
    val connections: List<ServerConnection> = emptyList(),
    val notice: ServersNotice? = null,
)

/**
 * The servers this app knows and the connections to them. Lists throughout, though signing in
 * accepts only one server for now.
 *
 * Changes run one after the other in [scope], which outlives every screen: leaving one can't
 * strand a token that the server just handed out.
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
    private val changes = Mutex()
    val state: StateFlow<ServersState> = mutableState.asStateFlow()

    init {
        scope.launch { restore() }
    }

    private suspend fun restore() {
        var notice: ServersNotice? = null
        val restored =
            withContext(io) {
                try {
                    profiles.load().map { profile ->
                        val credential =
                            try {
                                credentials.load(profile.id)
                            } catch (_: StorageException) {
                                notice = ServersNotice.SignInUnreadable
                                null
                            }
                        profile to credential
                    }
                } catch (_: StorageException) {
                    notice = ServersNotice.SignInUnreadable
                    emptyList()
                }
            }
        val connections = restored.mapNotNull { (profile, credential) -> credential?.let { connect(profile, it) } }
        mutableState.value = ServersState(true, restored.map { it.first }, connections, notice)
    }

    /** Null when signed in, otherwise why not. */
    suspend fun signIn(baseUrl: HttpUrl, password: String): SignInProblem? =
        add(baseUrl) { store -> signIn.login(baseUrl, password, store) }

    /** Null when signed in, otherwise why not. */
    suspend fun pair(link: PairingLink): SignInProblem? = add(link.baseUrl) { store -> signIn.pair(link, store) }

    private suspend fun add(
        baseUrl: HttpUrl,
        exchange: suspend (store: suspend (StoredCredential) -> Unit) -> Unit,
    ): SignInProblem? = change {
        val before = state.first { it.restored }
        before.connections.firstOrNull()?.let {
            return@change SignInProblem.AlreadyConnected(it.profile.name)
        }
        val profile = before.profiles.firstOrNull { it.baseUrl == baseUrl } ?: ServerProfile(baseUrl)
        try {
            exchange { credential ->
                withContext(io) { store(profile, credential, replaced = before.profiles - profile) }
                mutableState.value = ServersState(true, listOf(profile), listOf(connect(profile, credential)))
            }
            null
        } catch (e: SignInException) {
            e.problem
        }
    }

    private fun store(profile: ServerProfile, credential: StoredCredential, replaced: List<ServerProfile>) {
        credentials.save(profile.id, credential)
        try {
            profiles.save(listOf(profile))
        } catch (e: StorageException) {
            credentials.delete(profile.id)
            throw e
        }
        for (old in replaced) {
            chats.forget(old.id)
            drafts.forget(old.id)
            try {
                credentials.delete(old.id)
            } catch (_: StorageException) {
                // An unreadable leftover of a server that is no longer listed; nothing reads it again.
            }
        }
    }

    /**
     * Revokes the token and forgets it here. The app is signed out even if the server doesn't
     * confirm; [ServersState.notice] then says so. Returns a problem only when the phone couldn't
     * let go of a token that still works, in which case it stays signed in.
     */
    suspend fun signOut(connection: ServerConnection): SignInProblem? = change {
        if (connection !in state.value.connections) return@change null
        // While the token still works.
        connection.push.leave()
        val problem = signIn.revoke(connection.profile.baseUrl, connection.credential)
        val deleted = forget(connection)
        if (!deleted && problem != null) {
            connection.push.stay()
            return@change SignInProblem.NotStored
        }
        // A revoked token that couldn't be deleted is refused at the next start and dropped then.
        disconnect(connection, problem?.let { ServersNotice.NotRevoked(it) })
        chats.forget(connection.profile.id)
        drafts.forget(connection.profile.id)
        null
    }

    private fun connect(profile: ServerProfile, credential: StoredCredential): ServerConnection {
        val connection = ServerConnection(profile, credential, http, chats, drafts, phone, pushes, voice)
        connection.check()
        connection.follow(phase)
        connection.scope.launch {
            connection.state.first { it == ServerState.SignInExpired }
            // In the outer scope: disconnecting ends this one.
            scope.launch {
                change {
                    if (connection in state.value.connections) {
                        // A dead token that can't be deleted is refused again at the next start.
                        forget(connection)
                        disconnect(connection, ServersNotice.SignInExpired)
                    }
                }
            }
        }
        return connection
    }

    /** The connection to the server of a push message, or null when signed out there. */
    suspend fun connection(profile: UUID): ServerConnection? =
        state.first { it.restored }.connections.firstOrNull { it.profile.id == profile }

    private suspend fun forget(connection: ServerConnection): Boolean =
        withContext(io) {
            try {
                credentials.delete(connection.profile.id)
                true
            } catch (_: StorageException) {
                false
            }
        }

    /** The profile stays, so its address needn't be typed again. */
    private fun disconnect(connection: ServerConnection, notice: ServersNotice?) {
        connection.close()
        connection.push.end()
        mutableState.update { it.copy(connections = it.connections - connection, notice = notice) }
    }

    private suspend fun <T> change(block: suspend () -> T): T = scope.async { changes.withLock { block() } }.await()
}
