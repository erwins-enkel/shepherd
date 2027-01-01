package run.shepherd.android.ui

import java.io.File
import java.util.UUID
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.chat.MemoryChats
import run.shepherd.android.dictation.fakeVoice
import run.shepherd.android.push.FakePhone
import run.shepherd.android.push.MemoryPush
import run.shepherd.android.queues.UpNextSort
import run.shepherd.android.server.EncryptedCredentialStore
import run.shepherd.android.server.FakeShepherd
import run.shepherd.android.server.ProfileStore
import run.shepherd.android.server.Servers
import run.shepherd.android.server.SignIn
import run.shepherd.android.server.testKey
import run.shepherd.android.task.MemoryDrafts

/** The saved layout while nothing shows the list: after a shortcut, or with a session restored on top. */
class HerdViewModelTest {
    @get:Rule val folder = TemporaryFolder()

    private val first = FakeShepherd()
    private val second = FakeShepherd()
    private val scope = CoroutineScope(Dispatchers.Default)

    private class MemoryLayouts(var saved: HerdLayout) : HerdLayoutStore {
        override fun load(first: UUID?) = saved

        override fun save(layout: HerdLayout) {
            saved = layout
        }
    }

    @AfterTest
    fun stop() {
        scope.cancel()
        first.close()
        second.close()
    }

    private fun servers(): Servers {
        val http = OkHttpClient()
        return Servers(
            ProfileStore(File(folder.root, "profiles.json")),
            EncryptedCredentialStore(folder.root) { testKey() },
            MemoryChats(),
            MemoryDrafts(),
            FakePhone(),
            MemoryPush(),
            fakeVoice(),
            SignIn(http, "Pixel 9"),
            http,
            scope,
            Dispatchers.IO,
        )
    }

    private fun both(): Servers = servers().also {
        runBlocking {
            withTimeout(5_000) { it.state.first { state -> state.restored } }
            for (server in listOf(first, second)) assertNull(it.signIn(server.url, "hunter2"))
        }
    }

    @Test
    fun `a new task goes to the server of the last one before the list was ever shown`() {
        val servers = both()
        val connections = servers.state.value.connections
        assertEquals(2, connections.size)
        val last = connections[1].profile.id
        assertEquals(last, HerdViewModel(servers, MemoryLayouts(HerdLayout(taskServer = last))).taskServer(connections))
    }

    @Test
    fun `a new task opens where a draft waits, first on the server of the last one`() {
        val servers = both()
        val connections = servers.state.value.connections
        val (a, b) = connections.map { it.profile.id }
        val herd = HerdViewModel(servers, MemoryLayouts(HerdLayout(taskServer = b)))
        fun opens(vararg waiting: UUID) = herd.newTaskServer(connections) { it.profile.id in waiting }
        assertEquals(listOf(b, a, b), listOf(opens(), opens(a), opens(a, b)))
    }

    @Test
    fun `starting a task without the list keeps the rest of the layout`() {
        val servers = both()
        val (a, b) = servers.state.value.connections.map { it.profile.id }
        val arranged = HerdLayout(byRepo = true, collapsedRepos = setOf("site"), nextSort = UpNextSort.entries.last(), taskServer = a)
        val layouts = MemoryLayouts(arranged)
        HerdViewModel(servers, layouts).startedOn(b)
        assertEquals(arranged.copy(taskServer = b), layouts.saved)
    }

    @Test
    fun `nothing is saved before the saved servers are read`() {
        val arranged = HerdLayout(byRepo = true)
        val layouts = MemoryLayouts(arranged)
        // Its scope has ended, so it never gets to read them.
        scope.cancel()
        HerdViewModel(servers(), layouts).sortNext(UpNextSort.entries.last())
        assertEquals(arranged, layouts.saved)
    }
}
