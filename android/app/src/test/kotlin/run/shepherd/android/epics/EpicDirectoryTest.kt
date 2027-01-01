package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

@OptIn(ExperimentalCoroutinesApi::class)
class EpicDirectoryTest {
    private val server = FakeEpics()
    private val member = session("s-189", repo = calendar.repo).copy(epicParent = 193, issueNumber = 189)
    private val feed = MutableStateFlow(FeedState(HerdData(listOf(member)), loaded = true, live = true))

    private fun test(block: suspend TestScope.(EpicDirectory) -> Unit) =
        runTest(UnconfinedTestDispatcher()) { block(EpicDirectory(server, feed, backgroundScope) { NOW }) }

    private fun herd(change: HerdData.() -> HerdData) {
        feed.value = feed.value.copy(herd = feed.value.herd.change())
    }

    private val EpicDirectory.entry
        get() = entries.value[calendar]

    @Test
    fun `it reads the epics of sessions and the leading ones, and drops what is no longer needed`() = test {
        assertEquals(epic193(), it.entry?.epic)
        herd { copy(drain = mapOf("/repos/b" to drain(parent = 7, repo = "/repos/b"))) }
        assertEquals(listOf("epic 193", "epic 7"), server.reads)
        herd { copy(sessions = emptyList()) }
        assertNull(it.entry)
        it.open(calendar)
        herd { copy(sessions = listOf(session("other"))) }
        assertEquals(epic193(), it.entry?.epic, "an open epic stays")
        it.close(calendar)
        herd { copy(sessions = emptyList()) }
        assertNull(it.entry)
    }

    @Test
    fun `it reads again when a member moves, on a new connection and when asked, not for anything else`() = test {
        herd { copy(blocks = emptyMap(), recaps = emptyMap(), sessions = sessions.map { s -> s.copy(name = "renamed") }) }
        assertEquals(1, server.reads.size)
        herd { copy(git = mapOf("s-189" to git().copy(number = 5))) }
        assertEquals(2, server.reads.size)
        feed.value = feed.value.copy(live = false)
        herd { copy(git = emptyMap()) }
        assertEquals(2, server.reads.size, "nothing is read without a connection")
        feed.value = feed.value.copy(live = true)
        assertEquals(3, server.reads.size)
        feed.value = feed.value.copy(refreshing = true)
        assertEquals(4, server.reads.size)
    }

    @Test
    fun `what the server announces beats a read that is under way`() {
        val answer = CompletableDeferred<Unit>()
        server.epic = {
            answer.await()
            epic193(EpicRunStatus.running)
        }
        test {
            val paused = epic193(EpicRunStatus.paused)
            herd { copy(announcedEpics = mapOf(calendar to paused)) }
            assertEquals(paused, it.entry?.epic)
            answer.complete(Unit)
            assertEquals(paused, it.entry?.epic)
            assertEquals(1, it.entry?.read, "the read counts all the same")
        }
    }

    @Test
    fun `a failed read keeps what is known and says so`() = test {
        server.epic = { throw ServerProblemException(ServerProblem.Unreachable) }
        it.read(calendar).join()
        assertEquals(EpicEntry(epic193(), ServerProblem.Unreachable, 1), it.entry)
        server.epic = { epic193(EpicRunStatus.paused) }
        it.read(calendar).join()
        assertEquals(EpicEntry(epic193(EpicRunStatus.paused), null, 3), it.entry)
    }

    @Test
    fun `what is asked for during a read is read once more`() {
        val answer = CompletableDeferred<Unit>()
        server.epic = {
            answer.await()
            epic193()
        }
        test {
            val jobs = listOf(it.read(calendar), it.read(calendar))
            assertEquals(1, server.reads.size)
            answer.complete(Unit)
            assertTrue(jobs.all { job -> job.isCompleted })
            assertEquals(2, server.reads.size)
        }
    }
}
