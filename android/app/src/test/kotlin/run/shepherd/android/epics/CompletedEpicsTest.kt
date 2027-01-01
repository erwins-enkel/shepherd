package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.EpicLandingState
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.LandingAction
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.SessionFeed
import run.shepherd.android.server.Written

/** The cases of `CompletedEpicsTests.swift` about what is sent and read. The frames are in `FeedStateTest`. */
@OptIn(ExperimentalCoroutinesApi::class)
class CompletedEpicsTest {
    private val server = FakeEpics()
    private val row = completed()
    private val ready = row.copy(landingChecks = ChecksState.success, landingMergeable = true, landingReady = true)
    private val feed = MutableStateFlow(FeedState(HerdData(completedEpics = listOf(ready)), loaded = true, live = true))
    private val news = MutableStateFlow(emptyMap<String, Long>())
    private var rereads = 0

    private fun test(block: suspend TestScope.(CompletedEpics) -> Unit) =
        runTest(UnconfinedTestDispatcher()) { block(CompletedEpics(server, feed, news, { rereads++ }, backgroundScope)) }

    private fun listed(vararg rows: CompletedEpic) {
        feed.value = feed.value.copy(herd = feed.value.herd.copy(completedEpics = rows.toList()))
    }

    @Test
    fun `only what the server last called ready is landed`() = test {
        listed(row)
        it.settle(ready, LandingAction.Land)
        listed(ready.copy(landingPrNumber = 999))
        it.settle(ready, LandingAction.Land)
        listed()
        it.settle(ready, LandingAction.Land)
        assertEquals(emptyList(), server.writes)
        listed(ready)
        it.settle(ready, LandingAction.Land)
        it.settle(ready, LandingAction.Land)
        assertEquals(listOf("Land 193"), server.writes)
        assertEquals(setOf(ready.key), it.landing, "until the row says so")
        listed(ready.copy(landingState = EpicLandingState.merged))
        assertEquals(emptySet(), it.landing)
    }

    @Test
    fun `a landing that failed can be tried again`() = test {
        server.done = { Written.Refused(null, "merge failed") }
        it.settle(ready, LandingAction.Land)
        assertEquals(words(R.string.integrated_epics_land_failed), it.feedback(ready.key)?.text)
        assertEquals(emptySet(), it.landing)
        assertEquals(1, rereads)
        server.done = { Written.Lost }
        it.settle(ready, LandingAction.Land)
        assertEquals(Feedback.Tone.Warning, it.feedback(ready.key)?.tone)
        assertEquals(2, rereads)
    }

    @Test
    fun `a refused confirmation keeps the row, and one tap sends one`() {
        val answer = CompletableDeferred<Written<Unit>>()
        test {
            server.done = { answer.await() }
            it.settle(row, LandingAction.Acknowledge)
            it.settle(row, LandingAction.Acknowledge)
            assertTrue(it.busy(row.key))
            answer.complete(Written.Refused(null))
            assertFalse(it.busy(row.key))
            assertEquals(words(R.string.succeeded_epics_ack_failed), it.feedback(row.key)?.text)
            server.done = { Written.Done(Unit) }
            it.settle(row, LandingAction.Acknowledge)
            assertNull(it.feedback(row.key))
            assertEquals(2, server.writes.size)
        }
    }

    @Test
    fun `why no agent was started is put into words`() = test {
        val said =
            listOf("repairing", "not-conflicting", "busy").map { code ->
                server.done = { Written.Refused(code) }
                it.settle(row, LandingAction.ResolveConflicts)
                it.feedback(row.key)?.text
            }
        assertEquals(
            listOf(
                    R.string.integrated_epics_resolve_conflicts_repairing,
                    R.string.integrated_epics_resolve_conflicts_not_conflicting,
                    R.string.integrated_epics_resolve_conflicts_failed,
                )
                .map { id -> words(id) },
            said,
        )
    }

    @Test
    fun `nothing is sent without a connection`() = test {
        feed.value = feed.value.copy(live = false)
        it.settle(ready, LandingAction.Land)
        it.settle(ready, LandingAction.Dismiss)
        assertEquals(emptyList(), server.writes)
        assertEquals(Feedback.Tone.Failed, it.feedback(ready.key)?.tone)
    }

    @Test
    fun `the history is read while it is shown and when an epic finishes`() = test {
        fun reads() = server.reads.size
        news.value = mapOf(SessionFeed.EPIC_COMPLETED to 1)
        assertEquals(0, reads())
        server.history = { listOf(row) }
        it.showHistory()
        assertEquals(listOf(row), it.history.value)
        news.value = mapOf(SessionFeed.EPIC_COMPLETED to 1, SessionFeed.EPIC_CLEARED to 1)
        assertEquals(2, reads())
        news.value += SessionFeed.HELD_CHANGED to 1
        assertEquals(2, reads())
        server.history = { throw ServerProblemException(ServerProblem.Unreachable) }
        it.settle(row, LandingAction.Acknowledge)
        assertEquals(ServerProblem.Unreachable, it.history.problem)
        assertEquals(listOf(row), it.history.value, "what is known stays")
        it.hideHistory()
        news.value += SessionFeed.EPIC_CLEARED to 2
        assertEquals(3, reads())
    }
}
