package run.shepherd.android.server

import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import mockwebserver3.MockResponse
import okhttp3.OkHttpClient
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.chat.SavedChat
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.push.PushAddress
import run.shepherd.android.push.PushNote
import run.shepherd.android.push.PushState
import run.shepherd.android.task.MemoryDrafts
import run.shepherd.android.task.TaskDraft
import org.junit.Rule
import org.junit.rules.TemporaryFolder

/** Passes everything on until told to refuse. */
class FragileStore(private val inner: CredentialStore) : CredentialStore by inner {
    var refuseSave = false
    var refuseDelete = false

    override fun save(profile: UUID, credential: StoredCredential) =
        if (refuseSave) throw StorageException("full") else inner.save(profile, credential)

    override fun delete(profile: UUID) = if (refuseDelete) throw StorageException("locked") else inner.delete(profile)
}

class ServersTest {
    @get:Rule val folder = TemporaryFolder()

    private val server = FakeShepherd()
    private val scope = CoroutineScope(Dispatchers.Default)
    private val credentials by lazy { FragileStore(EncryptedCredentialStore(folder.root) { testKey() }) }
    private val profiles by lazy { ProfileStore(File(folder.root, "profiles.json")) }

    @AfterTest
    fun stop() {
        scope.cancel()
        server.close()
    }

    /** What a start of the app builds. */
    private val chats = MemoryChats()
    private val drafts = MemoryDrafts()
    private val phone = FakePhone()
    private val pushes = MemoryPush()

    private fun start(): Servers {
        val http = OkHttpClient()
        val servers = Servers(profiles, credentials, chats, drafts, phone, pushes, fakeVoice(), SignIn(http, "Pixel 9"), http, scope, Dispatchers.IO)
        servers.await { it.restored }
        return servers
    }

    private fun Servers.await(condition: (ServersState) -> Boolean) = runBlocking {
        withTimeout(5_000) { state.first(condition) }
    }

    private fun Servers.connection() = state.value.connections.single()

    private fun signedIn() = start().also { assertNull(runBlocking { it.signIn(server.url, "hunter2") }) }

    private fun link() = assertNotNull(PairingLink.parse(server.link()))

    private fun savedCredentials() = folder.root.list()!!.count { it.endsWith(".bin") }

    @Test
    fun `password and pairing both stay signed in after a restart`() = runBlocking {
        for (attempt in listOf<suspend (Servers) -> SignInProblem?>({ it.signIn(server.url, "x") }, { it.pair(link()) })) {
            val before = start()
            assertNull(attempt(before))
            val after = start()
            assertEquals(before.connection().profile, after.connection().profile)
            withTimeout(5_000) { after.connection().state.first { it is ServerState.Reachable } }
            after.signOut(after.connection())
        }
    }

    @Test
    fun `an offline server costs no sign-in`() = runBlocking {
        signedIn()
        server.close()
        val servers = start()
        withTimeout(5_000) { servers.connection().state.first { it is ServerState.Failed } }
        assertEquals(1, servers.state.value.connections.size)
        assertEquals(1, savedCredentials())
    }

    @Test
    fun `a token the server no longer accepts is dropped, its address kept`() {
        val servers = signedIn()
        server.on("GET /api/me", 401, refusal("unauthorized"))
        servers.connection().check()
        val state = servers.await { it.connections.isEmpty() }
        assertEquals(ServersNotice.SignInExpired, state.notice)
        assertEquals(server.url, state.profiles.single().baseUrl)
        assertEquals(0, savedCredentials())
    }

    @Test
    fun `an unreadable sign-in is told apart from none and replaced by a new one`() {
        assertNull(start().state.value.notice)
        signedIn()
        val file = folder.root.listFiles()!!.single { it.name.endsWith(".bin") }
        file.writeText("damaged damaged damaged")
        val servers = start()
        assertEquals(ServersNotice.SignInUnreadable, servers.state.value.notice)
        assertTrue(servers.state.value.connections.isEmpty())
        assertTrue(file.exists())
        assertNull(runBlocking { servers.signIn(server.url, "hunter2") })
        assertNull(servers.state.value.notice)
        assertEquals(1, start().state.value.connections.size)
    }

    @Test
    fun `a link doesn't replace the server, and its code isn't sent`() {
        val servers = signedIn()
        val profile = servers.connection().profile
        server.requests()
        assertEquals(SignInProblem.AlreadyConnected(profile.name), runBlocking { servers.pair(link()) })
        assertEquals(profile, servers.connection().profile)
        assertFalse(server.requests().any { it.first == "POST /api/pair" })
    }

    @Test
    fun `two attempts at once mint one token`() = runBlocking {
        val servers = start()
        val problems = List(2) { async(Dispatchers.Default) { servers.pair(link()) } }.map { it.await() }
        assertEquals(1, problems.count { it == null })
        assertEquals(1, server.requests().count { it.first == "POST /api/pair" })
    }

    @Test
    fun `leaving the screen doesn't strand the token`() {
        val servers = start()
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        server.on("POST /api/pair") {
            asked.countDown()
            answer.await()
            MockResponse(code = 201, body = MINTED)
        }
        val screen = scope.launch { servers.pair(link()) }
        asked.await()
        screen.cancel()
        answer.countDown()
        assertEquals(1, servers.await { it.connections.isNotEmpty() }.connections.size)
        assertEquals(1, savedCredentials())
    }

    @Test
    fun `another address replaces the signed-out server, the same one keeps its profile`() = runBlocking {
        val servers = signedIn()
        val first = servers.connection().profile
        servers.signOut(servers.connection())
        servers.signIn(server.url, "hunter2")
        assertEquals(first, servers.connection().profile)
        servers.signOut(servers.connection())

        val other = FakeShepherd()
        servers.signIn(other.url, "hunter2")
        assertEquals(listOf(other.url), start().state.value.profiles.map { it.baseUrl })
        other.close()
    }

    @Test
    fun `signing out revokes the token and forgets it`() {
        val servers = signedIn()
        assertNull(runBlocking { servers.signOut(servers.connection()) })
        assertEquals("DELETE /api/access-tokens/tok_1", server.requests().last { it.first.startsWith("DELETE") }.first)
        val state = start().state.value
        assertTrue(state.connections.isEmpty())
        assertEquals(1, state.profiles.size)
        assertNull(servers.state.value.notice)
    }

    @Test
    fun `only the operator's own sign-out deletes drafts`() {
        val servers = signedIn()
        val draft = SavedChat("not sent yet")
        val profile = servers.connection().profile.id
        chats.save(profile, "s1", draft)
        drafts.save(profile, TaskDraft("a new task"))
        server.on("GET /api/me", 401, refusal("unauthorized"))
        servers.connection().check()
        servers.await { it.connections.isEmpty() }
        assertEquals(draft, chats.load(profile, "s1"))
        assertEquals("a new task", drafts.load(profile).prompt)

        server.on("GET /api/me", 200, """{"authenticated":true}""")
        runBlocking {
            assertNull(servers.signIn(server.url, "hunter2"))
            assertEquals(profile, servers.connection().profile.id)
            servers.signOut(servers.connection())
        }
        assertEquals(SavedChat(), chats.load(profile, "s1"))
        assertEquals(TaskDraft(), drafts.load(profile))
    }

    @Test
    fun `an unconfirmed revocation signs out here and says so`() {
        val servers = signedIn()
        server.on("DELETE /api/access-tokens/tok_1", 403, refusal("operator_session_required"))
        assertNull(runBlocking { servers.signOut(servers.connection()) })
        assertEquals(ServersNotice.NotRevoked(SignInProblem.Forbidden), servers.state.value.notice)
        assertEquals(0, savedCredentials())
    }

    @Test
    fun `a token that is neither revoked nor deleted keeps the app signed in`() {
        val servers = signedIn()
        credentials.refuseDelete = true
        server.on("DELETE /api/access-tokens/tok_1", 500)
        assertEquals(SignInProblem.NotStored, runBlocking { servers.signOut(servers.connection()) })
        assertEquals(1, servers.state.value.connections.size)

        server.on("DELETE /api/access-tokens/tok_1", 200, """{"ok":true}""")
        assertNull(runBlocking { servers.signOut(servers.connection()) })
        assertTrue(servers.state.value.connections.isEmpty())
    }

    @Test
    fun `a sign-in that can't be saved is none`() {
        credentials.refuseSave = true
        val servers = start()
        assertEquals(SignInProblem.NotStored, runBlocking { servers.signIn(server.url, "hunter2") })
        assertTrue(servers.state.value.connections.isEmpty())
        assertEquals("DELETE /api/access-tokens/tok_1", server.requests().last().first)
    }

    private fun registered(): Servers {
        server.acceptPush()
        val servers = signedIn()
        val push = servers.connection().push
        phone.onRegister = { _, _ -> push.arrived(PushAddress("https://fcm.example/e1", "pub", "auth")) }
        push.refresh()
        runBlocking { withTimeout(5_000) { push.state.first { it is PushState.Active } } }
        push.show(PushNote("waiting", sessionId = "s1", tag = "s1"))
        server.requests()
        return servers
    }

    @Test
    fun `signing out ends push before the token`() {
        val servers = registered()
        val connection = servers.connection()
        assertNull(runBlocking { servers.signOut(connection) })
        assertEquals(
            listOf("POST /api/push/unsubscribe", "DELETE /api/access-tokens/tok_1"),
            server.requests().map { it.first }.filterNot { it.startsWith("GET") },
        )
        connection.push.show(PushNote("late", sessionId = "s1", tag = "s1"))
        assertTrue(phone.shown.isEmpty())
        assertNull(runBlocking { servers.connection(connection.profile.id) })
    }

    @Test
    fun `without the server, or with a dead token, push ends on the phone`() {
        for (end in listOf<(Servers) -> Unit>(
            {
                server.on("POST /api/push/unsubscribe", 500)
                server.on("DELETE /api/access-tokens/tok_1", 500)
                runBlocking { it.signOut(it.connection()) }
            },
            {
                server.on("GET /api/me", 401, refusal("unauthorized"))
                it.connection().check()
                it.await { state -> state.connections.isEmpty() }
            },
        )) {
            val servers = registered()
            val profile = servers.connection().profile.id
            end(servers)
            assertEquals("unregister", phone.calls.last())
            assertTrue(phone.shown.isEmpty())
            assertTrue(pushes.endpoints(profile).isEmpty())
        }
    }

    @Test
    fun `a failed sign-out registers for push again`() {
        val servers = registered()
        credentials.refuseDelete = true
        server.on("DELETE /api/access-tokens/tok_1", 500)
        assertEquals(SignInProblem.NotStored, runBlocking { servers.signOut(servers.connection()) })
        assertTrue("e1" in server.awaitRequest("POST /api/push/subscribe"))
    }
}
