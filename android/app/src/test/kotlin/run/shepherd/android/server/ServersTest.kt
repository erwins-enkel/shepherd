package run.shepherd.android.server

import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertSame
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
import org.junit.Rule
import org.junit.rules.TemporaryFolder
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
        other.close()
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
            after.remove(after.connection().profile.id)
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
        assertEquals(ServersNotice.SignInExpired, state.notices.single().what)
        assertEquals(server.url, state.profiles.single().baseUrl)
        assertEquals(0, savedCredentials())
    }

    @Test
    fun `an unreadable sign-in is told apart from none and replaced by a new one`() {
        assertTrue(start().state.value.notices.isEmpty())
        signedIn()
        val file = folder.root.listFiles()!!.single { it.name.endsWith(".bin") }
        file.writeText("damaged damaged damaged")
        val servers = start()
        assertEquals(ServersNotice.SignInUnreadable, servers.state.value.notices.single().what)
        assertTrue(servers.state.value.connections.isEmpty())
        assertTrue(file.exists())
        assertNull(runBlocking { servers.signIn(server.url, "hunter2") })
        assertTrue(servers.state.value.notices.isEmpty())
        assertEquals(1, start().state.value.connections.size)
    }

    @Test
    fun `a link to a connected server isn't used, and its code isn't sent`() {
        val servers = signedIn()
        val profile = servers.connection().profile
        server.requests()
        assertEquals(SignInProblem.AlreadyConnected(profile.name), runBlocking { servers.pair(link()) })
        assertEquals(profile, servers.connection().profile)
        assertFalse(server.requests().any { it.first == "POST /api/pair" })
    }

    @Test
    fun `two attempts at the same server mint one token`() = runBlocking {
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
    fun `removing revokes the token and forgets the server`() {
        val servers = signedIn()
        assertNull(runBlocking { servers.remove(servers.connection().profile.id) })
        assertEquals("DELETE /api/access-tokens/tok_1", server.requests().last { it.first.startsWith("DELETE") }.first)
        val state = start().state.value
        assertTrue(state.connections.isEmpty())
        assertTrue(state.profiles.isEmpty())
        assertEquals(0, savedCredentials())
        assertTrue(servers.state.value.notices.isEmpty())
    }

    @Test
    fun `only removing a server deletes its drafts`() {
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
            servers.remove(servers.connection().profile.id)
        }
        assertEquals(SavedChat(), chats.load(profile, "s1"))
        assertEquals(TaskDraft(), drafts.load(profile))
    }

    @Test
    fun `an unconfirmed revocation removes the server here and says so`() {
        val servers = signedIn()
        server.on("DELETE /api/access-tokens/tok_1", 403, refusal("operator_session_required"))
        assertNull(runBlocking { servers.remove(servers.connection().profile.id) })
        val notice = servers.state.value.notices.single()
        assertEquals(ServersNotice.NotRevoked(SignInProblem.Forbidden) to server.url, notice.what to notice.server?.baseUrl)
        servers.dismiss(notice)
        assertTrue(servers.state.value.notices.isEmpty())
        assertEquals(0, savedCredentials())
    }

    @Test
    fun `a token that is neither revoked nor deleted keeps the server`() {
        val servers = signedIn()
        credentials.refuseDelete = true
        server.on("DELETE /api/access-tokens/tok_1", 500)
        assertEquals(SignInProblem.NotStored, runBlocking { servers.remove(servers.connection().profile.id) })
        assertEquals(1, servers.state.value.connections.size)

        server.on("DELETE /api/access-tokens/tok_1", 200, """{"ok":true}""")
        assertNull(runBlocking { servers.remove(servers.connection().profile.id) })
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
    fun `removing ends push before the token`() {
        val servers = registered()
        val connection = servers.connection()
        assertNull(runBlocking { servers.remove(connection.profile.id) })
        assertEquals(
            listOf("POST /api/push/unsubscribe", "DELETE /api/access-tokens/tok_1"),
            server.requests().map { it.first }.filterNot { it.startsWith("GET") },
        )
        connection.push.show(PushNote("late", sessionId = "s1", tag = "s1"))
        assertTrue(phone.shown.isEmpty())
        assertNull(runBlocking { servers.signedIn(connection.profile.id) })
    }

    @Test
    fun `without the server, or with a dead token, push ends on the phone`() {
        for (end in listOf<(Servers) -> Unit>(
            {
                server.on("POST /api/push/unsubscribe", 500)
                server.on("DELETE /api/access-tokens/tok_1", 500)
                runBlocking { it.remove(it.connection().profile.id) }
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
    fun `a failed removal registers for push again`() {
        val servers = registered()
        credentials.refuseDelete = true
        server.on("DELETE /api/access-tokens/tok_1", 500)
        assertEquals(SignInProblem.NotStored, runBlocking { servers.remove(servers.connection().profile.id) })
        assertTrue("e1" in server.awaitRequest("POST /api/push/subscribe"))
    }

    private val other = FakeShepherd()

    /** Both servers in the list, [server] first. */
    private fun both() = signedIn().also { assertNull(runBlocking { it.signIn(other.url, "hunter2") }) }

    private fun Servers.addresses() = state.value.connections.map { it.profile.baseUrl }

    private fun Servers.of(server: FakeShepherd) = state.value.profiles.single { it.baseUrl == server.url }

    private fun deletions(server: FakeShepherd) = server.requests().filter { it.first.startsWith("DELETE") }.map { it.first }

    /** Answers [route] only after the returned latch opens; the first one opens once it was asked. */
    private fun FakeShepherd.hold(route: String, body: String): Pair<CountDownLatch, CountDownLatch> {
        val asked = CountDownLatch(1)
        val answer = CountDownLatch(1)
        on(route) {
            asked.countDown()
            answer.await()
            MockResponse(code = 201, body = body)
        }
        return asked to answer
    }

    @Test
    fun `a second server joins the first, and both are there after a restart`() {
        val servers = both()
        assertEquals(listOf(server.url, other.url), servers.addresses())
        assertEquals(listOf(server.url, other.url), start().addresses())
        assertEquals(2, savedCredentials())
    }

    @Test
    fun `pairing again keeps the profile, its drafts and the other server`() {
        val servers = both()
        val profile = servers.of(server)
        chats.save(profile.id, "s1", SavedChat("draft"))
        server.on("GET /api/me", 401, refusal("unauthorized"))
        servers.state.value.connection(profile.id)!!.check()
        servers.await { it.connections.size == 1 }
        server.on("GET /api/me", 200, """{"authenticated":true}""")
        assertNull(runBlocking { servers.pair(link()) })
        assertEquals(profile.id, servers.of(server).id)
        assertEquals(listOf(server.url, other.url), servers.addresses())
        assertEquals("draft", chats.load(profile.id, "s1").draft)
        assertTrue(servers.state.value.notices.isEmpty())
    }

    @Test
    fun `disconnecting parks a server with its sign-in, also over a restart`() {
        val before = both()
        val id = before.of(server).id
        chats.save(id, "s1", SavedChat("draft"))
        server.requests()
        assertNull(runBlocking { before.disconnect(id) })
        for (servers in listOf(before, start())) {
            assertEquals(listOf(other.url), servers.addresses())
            assertEquals(listOf(id), servers.state.value.parked.map { it.profile.id })
            // Notifications still find it.
            assertNotNull(runBlocking { servers.signedIn(id) })
        }
        assertEquals(emptyList(), deletions(server))
        assertEquals(2, savedCredentials())
        assertEquals("draft", chats.load(id, "s1").draft)
        val after = start()
        assertNull(runBlocking { after.connect(id) })
        assertEquals(listOf(server.url, other.url), after.addresses())
        assertEquals(listOf(server.url, other.url), start().addresses())
    }

    @Test
    fun `a new sign-in to a parked server revokes the old token`() {
        val servers = signedIn()
        runBlocking { servers.disconnect(servers.connection().profile.id) }
        server.on("POST /api/pair", 201, MINTED.replace("tok_1", "tok_2").replace(TOKEN, "shp_second"))
        assertNull(runBlocking { servers.pair(link()) })
        assertEquals(listOf("DELETE /api/access-tokens/tok_1"), deletions(server))
        assertEquals("tok_2", servers.connection().credential.tokenId)
        assertTrue(servers.state.value.parked.isEmpty())
    }

    @Test
    fun `a parked server can be removed, and the other one stays`() {
        val servers = both()
        val id = servers.of(server).id
        runBlocking {
            servers.disconnect(id)
            assertNull(servers.remove(id))
        }
        assertEquals(listOf("DELETE /api/access-tokens/tok_1"), deletions(server))
        assertEquals(emptyList(), deletions(other))
        assertEquals(listOf(other.url), start().state.value.profiles.map { it.baseUrl })
        assertEquals(1, savedCredentials())
    }

    @Test
    fun `removing during a sign-in revokes the token it still gets`() {
        val servers = signedIn()
        val id = servers.connection().profile.id
        runBlocking { servers.disconnect(id) }
        server.on("DELETE /api/access-tokens/tok_2", 200, """{"ok":true}""")
        val (asked, answer) = server.hold("POST /api/pair", MINTED.replace("tok_1", "tok_2"))
        val pairing = scope.async { servers.pair(link()) }
        asked.await()
        val removal = scope.async { servers.remove(id) }
        servers.await { id in it.removing }
        answer.countDown()
        runBlocking { withTimeout(5_000) { pairing.await() to removal.await() } }
        assertEquals(listOf("tok_1", "tok_2"), deletions(server).map { it.substringAfterLast('/') })
        assertTrue(start().state.value.profiles.isEmpty())
        assertEquals(0, savedCredentials())
        assertTrue(servers.state.value.removing.isEmpty())
    }

    @Test
    fun `a removed server isn't brought back by what happens to another one`() {
        val servers = signedIn()
        val (asked, answer) = other.hold("POST /api/login", """{"ok":true}""")
        val joining = scope.async { servers.signIn(other.url, "x") }
        asked.await()
        runBlocking { assertNull(servers.remove(servers.of(server).id)) }
        other.on("POST /api/login", 200, """{"ok":true}""")
        answer.countDown()
        runBlocking { withTimeout(5_000) { joining.await() } }
        assertFalse(server.url in start().state.value.profiles.map { it.baseUrl })
    }

    @Test
    fun `a server that hangs holds up no other one`() {
        val servers = signedIn()
        val (asked, answer) = server.hold("DELETE /api/access-tokens/tok_1", """{"ok":true}""")
        val removal = scope.launch { servers.remove(servers.of(server).id) }
        asked.await()
        runBlocking {
            withTimeout(5_000) {
                assertNull(servers.signIn(other.url, "hunter2"))
                val id = servers.of(other).id
                assertNull(servers.disconnect(id))
                assertNull(servers.connect(id))
                servers.state.value.connection(id)!!.state.first { it is ServerState.Reachable }
            }
        }
        assertTrue(removal.isActive)
        answer.countDown()
    }

    @Test
    fun `an expired sign-in says which server it is about and leaves the other alone`() {
        val servers = both()
        assertNull(runBlocking { servers.rename(servers.of(other).id, "Studio") })
        other.on("GET /api/me", 401, refusal("unauthorized"))
        servers.state.value.connections.last().check()
        val state = servers.await { it.connections.size == 1 }
        assertEquals("Studio", state.notices.single().server?.name)
        assertEquals(other.url, state.notices.single().server?.baseUrl)
        assertEquals(listOf(server.url), state.connections.map { it.profile.baseUrl })
        assertEquals(2, state.profiles.size)
    }

    @Test
    fun `a parked server still shows its notifications`() {
        val servers = registered()
        val id = servers.connection().profile.id
        phone.shown.clear()
        runBlocking {
            servers.disconnect(id)
            servers.signedIn(id)!!.push.show(PushNote("waiting", sessionId = "s1", tag = "s1"))
        }
        assertEquals(1, phone.shown.size)
        assertEquals(setOf("https://fcm.example/e1"), pushes.endpoints(id))
    }

    @Test
    fun `what an older version saved is connected`() {
        val id = signedIn().connection().profile.id
        val file = File(folder.root, "profiles.json")
        file.writeText(file.readText().replace(",\"connected\":true", ""))
        assertFalse("connected" in file.readText())
        assertEquals(id, start().connection().profile.id)
    }

    @Test
    fun `removing a server whose sign-in can't be read says that its token was never revoked`() {
        val servers = registered()
        val id = servers.connection().profile.id
        pushes.saveDirect(id, "me")
        folder.root.listFiles()!!.single { it.name.endsWith(".bin") }.writeText("damaged damaged damaged")
        val after = start()
        // Nothing it sends can be shown, so another server may pass it on.
        assertEquals(emptyMap(), pushes.direct())
        after.dismiss(after.state.value.notices.single())
        assertNull(runBlocking { after.remove(id) })
        assertEquals(ServersNotice.NeverRevoked to server.url, after.state.value.notices.single().let { it.what to it.server?.baseUrl })
        assertTrue(after.state.value.profiles.isEmpty())
        assertEquals("unregister", phone.calls.last())
        assertTrue(pushes.endpoints(id).isEmpty())
    }

    @Test
    fun `removing a server whose sign-in expired needs no notice`() {
        val servers = signedIn()
        server.on("GET /api/me", 401, refusal("unauthorized"))
        servers.connection().check()
        val id = servers.await { it.connections.isEmpty() }.profiles.single().id
        assertNull(runBlocking { servers.remove(id) })
        assertTrue(servers.state.value.notices.isEmpty())
    }

    @Test
    fun `an old token that may still work isn't taken for a removal`() {
        val servers = signedIn()
        runBlocking { servers.disconnect(servers.connection().profile.id) }
        server.on("DELETE /api/access-tokens/tok_1", 500)
        assertNull(runBlocking { servers.signIn(server.url, "hunter2") })
        assertIs<ServersNotice.OldNotRevoked>(servers.state.value.notices.single().what)
        assertEquals(1, servers.state.value.connections.size)
    }

    @Test
    fun `whether a server relays is known while it is disconnected, also after a restart`() {
        server.on("GET /api/instance", 200, """{"instanceId":"me","name":"x","version":"3","federationApi":1,"platform":"linux","arch":"x64","pushRelay":true}""")
        val servers = signedIn()
        servers.await { it.profiles.single().identity != null }
        runBlocking { servers.disconnect(servers.connection().profile.id) }
        for (known in listOf(servers, start()))
            assertEquals(Identity("me", relaysPush = true), known.state.value.parked.single().identity.state.value)
    }

    @Test
    fun `a name of the operator's own stays over a restart, a new sign-in and a disconnect`() = runBlocking {
        val servers = both()
        val id = servers.of(server).id
        val open = servers.state.value.connection(id)
        assertNull(servers.rename(id, "  Studio "))
        assertEquals("Studio", servers.of(server).name)
        // The screens keep what they have open.
        assertSame(open, servers.state.value.connection(id))
        assertEquals("Studio", open?.profile?.name)
        assertNull(servers.disconnect(id))
        assertNull(servers.pair(link()))
        assertEquals("Studio", servers.of(server).name)
        val again = start()
        again.await { it.restored }
        assertEquals("Studio", again.state.value.connection(id)?.profile?.name)
        assertNull(again.rename(id, " "))
        assertEquals(ServerProfile.hostName(server.url), again.of(server).name)
    }
}
