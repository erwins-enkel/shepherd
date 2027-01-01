package run.shepherd.android.steers

import androidx.compose.ui.text.input.TextFieldValue
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.session
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SteerServer
import run.shepherd.android.server.Written

/** The library cases of `SteerScopeTests.swift` and `IOSSteersTests.swift`, and what Android adds to them. */
@OptIn(ExperimentalCoroutinesApi::class)
class ServerSteersTest {
    private val server =
        object : SteerServer {
            var list = listOf(steer("a"))
            var repos = listOf(repo("a"))
            var readFails = false
            var namesFail = false
            var outcome: (suspend (List<ComposeSteer>) -> Written<List<ComposeSteer>>)? = null
            val saves = mutableListOf<List<ComposeSteer>>()

            var reading: CompletableDeferred<Unit>? = null

            override suspend fun steers(): List<ComposeSteer> {
                val (fails, read) = readFails to list
                reading?.await()
                return if (fails) throw ServerProblemException(ServerProblem.Unreachable) else read
            }

            override suspend fun repos() =
                if (namesFail) throw ServerProblemException(ServerProblem.NotShepherd) else repos

            override suspend fun save(steers: List<ComposeSteer>): Written<List<ComposeSteer>> {
                saves += steers
                outcome?.let { return it(steers) }
                list = steers
                return Written.Done(steers)
            }
        }

    private fun TestScope.library() = ServerSteers(server, backgroundScope) { "new" }

    private fun TestScope.loaded() = library().also { launch { it.load() }.also { runCurrent() } }

    @Test
    fun `the session's repo is found by its path`() = runTest {
        server.list = listOf(steer("mine", repos = listOf("a")), steer("other", repos = listOf("x")))
        val library = loaded()
        assertEquals(listOf("mine"), library.barSteers(session()).ids())
        assertEquals(emptyList(), library.barSteers(session(repo = "/repos/unknown")))
        assertNull(library.loadProblem)
    }

    @Test
    fun `a failed read says so and keeps what was there`() = runTest {
        server.readFails = true
        val library = loaded()
        assertNull(library.steers)
        assertEquals(ServerProblem.Unreachable, library.loadProblem)
        server.readFails = false
        server.namesFail = true
        library.load()
        assertEquals(listOf("a"), library.steers?.ids())
        assertEquals(ServerProblem.NotShepherd, library.loadProblem)
        server.readFails = true
        library.load()
        assertEquals(listOf("a"), library.steers?.ids())
    }

    @Test
    fun `a change clears a failed read of the steers, but not one of the repo names`() = runTest {
        server.list = listOf(steer("a"), steer("b"), steer("c"))
        val library = loaded()
        server.readFails = true
        server.namesFail = true
        library.load()
        assertEquals(ServerProblem.Unreachable, library.loadProblem)
        server.readFails = false
        library.remove("a")
        runCurrent()
        assertEquals(ServerProblem.NotShepherd, library.loadProblem)
        server.namesFail = false
        library.load()
        assertNull(library.loadProblem)
        server.readFails = true
        library.load()
        server.readFails = false
        library.remove("b")
        runCurrent()
        assertNull(library.loadProblem)
    }

    @Test
    fun `a read from before a change neither undoes it nor reports its own failure`() = runTest {
        for (fails in listOf(false, true)) {
            server.list = listOf(steer("a"), steer("b"))
            val library = loaded()
            val late = CompletableDeferred<Unit>()
            server.reading = late
            server.readFails = fails
            backgroundScope.launch { library.load() }
            runCurrent()
            server.reading = null
            server.readFails = false
            library.remove("a")
            runCurrent()
            late.complete(Unit)
            runCurrent()
            assertEquals(listOf("b"), library.steers?.ids())
            assertNull(library.loadProblem)
        }
    }

    @Test
    fun `an edit is applied to a fresh list, so others' changes survive`() = runTest {
        val library = loaded()
        // Added elsewhere since then.
        server.list = listOf(steer("a"), steer("b", repos = listOf("x")))
        library.write(library.steers!!.single())
        library.edit { copy(label = " renamed ") }
        library.saveDraft()
        runCurrent()
        assertEquals(listOf("renamed", "b"), server.saves.single().map { it.label })
        assertEquals(listOf("x"), server.saves.single().last().repos)
        assertEquals(listOf("a", "b"), library.steers?.ids())
        assertNull(library.draft)

        library.write(null)
        library.edit { copy(label = "c", text = "do c") }
        library.saveDraft()
        runCurrent()
        assertEquals(listOf("a", "b", "new"), library.steers?.ids())
    }

    @Test
    fun `removing drops only that steer, and moving swaps two`() = runTest {
        server.list = listOf(steer("a"), steer("b"), steer("c"))
        val library = loaded()
        library.move("a", "b", after = true)
        runCurrent()
        assertEquals(listOf("b", "a", "c"), server.list.ids())
        library.remove("a")
        runCurrent()
        assertEquals(listOf("b", "c"), library.steers?.ids())
        // Already gone: nothing to save.
        library.remove("a")
        runCurrent()
        assertEquals(2, server.saves.size)
        assertNull(library.saveProblem)
    }

    @Test
    fun `a failed save keeps list and draft and says why`() = runTest {
        val library = loaded()
        library.write(null)
        library.edit { copy(label = "b", text = "do b") }
        val problems =
            listOf(
                Written.Refused("x", "read-only") to SteerSaveProblem.Refused("read-only"),
                Written.Offline to SteerSaveProblem.Server(ServerProblem.Unreachable),
                Written.Lost to SteerSaveProblem.Unconfirmed,
            )
        for ((answer, problem) in problems) {
            server.outcome = { answer }
            library.saveDraft()
            runCurrent()
            assertEquals(problem, library.saveProblem)
            assertFalse(library.saving)
            assertEquals(listOf("a"), library.steers?.ids())
            assertNotNull(library.draft)
        }
        server.readFails = true
        library.saveDraft()
        runCurrent()
        assertEquals(SteerSaveProblem.Server(ServerProblem.Unreachable), library.saveProblem)
        assertEquals(problems.size, server.saves.size)
    }

    @Test
    fun `a save without an answer shows what the server has, and saving again adds nothing twice`() = runTest {
        val library = loaded()
        library.write(null)
        library.edit { copy(label = "b", text = "do b") }
        server.outcome = {
            server.list = it
            Written.Lost
        }
        library.saveDraft()
        runCurrent()
        assertEquals(listOf("a", "new"), library.steers?.ids())
        server.outcome = null
        library.saveDraft()
        runCurrent()
        assertEquals(listOf("a", "new"), server.list.ids())
        assertNull(library.draft)
    }

    @Test
    fun `a new draft is for the bar and can't be saved empty`() = runTest {
        val library = loaded()
        library.write(null)
        assertTrue(library.draft!!.isNew && library.draft!!.steer.inSteerBar)
        library.saveDraft()
        runCurrent()
        assertEquals(emptyList(), server.saves)
        library.write(steer("a"))
        assertFalse(library.draft!!.isNew)
        library.discard()
        assertNull(library.draft)
    }

    @Test
    fun `what was dictated for one draft doesn't get into the next`() = runTest {
        val library = loaded()
        library.write(steer("a"))
        val first = library.text()
        first.edit(TextFieldValue("for a"))
        assertEquals("for a", library.draft!!.steer.text)
        library.discard()
        library.write(steer("b"))
        val before = library.draft
        first.edit(TextFieldValue("late"))
        assertEquals(before, library.draft)
        library.text().edit(TextFieldValue("for b"))
        assertEquals("for b", library.draft!!.steer.text)
    }

    @Test
    fun `there are at most 40 steers`() = runTest {
        server.list = List(SteerRules.MAX_STEERS) { steer("s$it") }
        val library = loaded()
        library.write(null)
        library.edit { copy(label = "b", text = "do b") }
        library.saveDraft()
        runCurrent()
        assertEquals(SteerSaveProblem.TooMany, library.saveProblem)
        assertEquals(emptyList(), server.saves)
    }

    @Test
    fun `one change at a time`() = runTest {
        server.list = listOf(steer("a"), steer("b"))
        val library = loaded()
        val answer = CompletableDeferred<Written<List<ComposeSteer>>>()
        server.outcome = { answer.await() }
        library.remove("a")
        runCurrent()
        assertTrue(library.saving)
        library.remove("b")
        runCurrent()
        assertEquals(1, server.saves.size)
        answer.complete(Written.Done(listOf(steer("b"))))
        runCurrent()
        assertFalse(library.saving)
        assertEquals(listOf("b"), library.steers?.ids())
    }

    private fun repo(name: String, slug: String? = null, path: String = "/repos/$name") =
        Repo(name = name, path = path, display = name, realPath = path, isFork = false, hidden = false, remoteSlug = slug)

    private val mirrored =
        session(repo = "/Users/me/a")
            .copy(host = SessionHost("mac", "MacBook", InstancePlatform.macos), remoteSlug = "Me/Thing")

    @Test
    fun `a mirrored session's repo is found by its project, never by its path`() {
        val repos = listOf(repo("local", "me/thing"), repo("other", "me/other"), repo("same", path = "/Users/me/a"))
        assertEquals("local", SteerScope.repoName(mirrored, repos))
        assertNull(SteerScope.repoName(mirrored, repos + repo("second", "me/thing")))
        assertNull(SteerScope.repoName(mirrored.copy(remoteSlug = null), repos))
        assertEquals("same", SteerScope.repoName(mirrored.copy(host = null), repos))
    }
}
