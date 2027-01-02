package run.shepherd.android.repo

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

@OptIn(ExperimentalCoroutinesApi::class)
class RepoDefaultsTest {
    private val herd =
        HerdData(
            listOf(session("open"), session("same"), session("merged", repo = "/b"), session("none", repo = "/c"), session("old", SessionStatus.archived, "/d")),
            git = mapOf("open" to git(), "same" to git(), "merged" to git(PrState.merged), "old" to git()),
        )
    private val feed = MutableStateFlow(FeedState(herd, loaded = true, live = true))
    private val asked = mutableListOf<String>()
    private var answer: suspend () -> RepoConfig = { config("autopilotEnabled" to true) }

    @Test
    fun `only repositories with an open pull request are read, once until the connection was lost`() = runTest {
        val defaults = RepoDefaults({ asked += it; answer() }, feed, backgroundScope)
        defaults.follow()
        runCurrent()
        feed.value = feed.value.copy(herd = herd.copy(sessions = herd.sessions.reversed()))
        runCurrent()
        assertEquals(listOf("/repos/a"), asked)
        assertEquals(true, defaults.state.value["/repos/a"]?.autopilotEnabled)
        feed.value = feed.value.copy(live = false)
        runCurrent()
        feed.value = feed.value.copy(live = true)
        runCurrent()
        assertEquals(2, asked.size)
    }

    @Test
    fun `being read and couldn't be read are told apart`() = runTest {
        val held = CompletableDeferred<RepoConfig>()
        answer = { held.await() }
        val defaults = RepoDefaults({ answer() }, feed, backgroundScope)
        defaults.follow()
        runCurrent()
        assertEquals(emptyMap(), defaults.state.value)
        held.completeExceptionally(ServerProblemException(ServerProblem.Unreachable))
        runCurrent()
        assertEquals(mapOf<String, RepoConfig?>("/repos/a" to null), defaults.state.value)
        defaults.learn("/repos/a", config("autoMergeEnabled" to true))
        assertEquals(true, defaults.state.value["/repos/a"]?.autoMergeEnabled)
    }
}
