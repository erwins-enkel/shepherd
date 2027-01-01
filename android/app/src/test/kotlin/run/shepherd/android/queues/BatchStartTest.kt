package run.shepherd.android.queues

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written

@OptIn(ExperimentalCoroutinesApi::class)
class BatchStartTest {
    private class Side(scope: TestScope, name: String, launch: Launch) {
        val server = FakeQueues()
        val live = MutableStateFlow(true)
        val queues = ServerQueues(server, live, MutableStateFlow(emptyMap()), {}, scope.backgroundScope)
        val source = QueueSource(UUID.randomUUID(), name, queues, emptySet())

        init {
            server.upNext = { Versioned.New(snapshot(section((1L..5L).map { issue(it) }), section(listOf(issue(6, "/b")), repo = "/b")), null) }
            server.facts = { launch.facts ?: offline() }
            queues.show(HerdLens.Next)
            scope.runCurrent()
        }

        fun select(vararg numbers: Long) = numbers.forEach { queues.toggle(if (it == 6L) issue(6, "/b") else issue(it)) }
    }

    private val start = BatchStart()

    private fun test(studio: Launch = launch(claude), laptop: Launch = launch(claude), body: TestScope.(Side, Side) -> Unit) = runTest {
        body(Side(this, "studio", studio), Side(this, "laptop", laptop))
    }

    private fun selected(vararg sides: Side) = BatchStart.selected(sides.map { it.source })

    @Test
    fun `each server gets one request with its own issues`() = test { studio, laptop ->
        studio.select(1, 2)
        laptop.select(1)
        start.request(selected(studio, laptop))
        runCurrent()
        assertEquals(listOf("start 1,2 claude"), studio.server.writes)
        assertEquals(listOf("start 1 claude"), laptop.server.writes)
        assertEquals(1, start.sent)
        assertEquals(emptyMap(), selected(studio, laptop))
    }

    @Test
    fun `one server's failure leaves the other one's start alone`() = test { studio, laptop ->
        studio.select(1)
        laptop.select(2)
        studio.server.start = { Written.Refused(null, "no") }
        start.request(selected(studio, laptop))
        runCurrent()
        assertEquals(Feedback.Tone.Failed, studio.queues.next.feedback?.tone)
        assertEquals(Feedback.Tone.Done, laptop.queues.next.feedback?.tone)
        assertEquals(listOf(studio.queues), selected(studio, laptop).keys.toList())
    }

    @Test
    fun `a server that is gone says so and keeps its selection`() = test { studio, laptop ->
        studio.select(1)
        laptop.select(2)
        studio.live.value = false
        runCurrent()
        start.request(selected(studio, laptop))
        runCurrent()
        assertEquals(emptyList(), studio.server.writes)
        assertEquals(Feedback.Tone.Failed, studio.queues.next.feedback?.tone)
        assertEquals(1, selected(studio).values.single().size)
        assertEquals(listOf("start 2 claude"), laptop.server.writes)
        assertFalse(BatchStart.free(selected(studio)), "alone, there is nobody to send it to")
    }

    @Test
    fun `nothing starts while one of them is busy`() = test { studio, laptop ->
        val answer = CompletableDeferred<Written<UpNextStartResult>>()
        studio.server.start = { answer.await() }
        studio.select(1)
        start.request(selected(studio))
        runCurrent()
        laptop.select(1)
        start.request(selected(studio, laptop))
        runCurrent()
        assertEquals(1, studio.server.writes.size)
        assertEquals(emptyList(), laptop.server.writes)
        answer.complete(Written.Lost)
        runCurrent()
    }

    @Test
    fun `what the picked repository hides isn't started`() = test { studio, _ ->
        studio.select(1, 6)
        val inB = QueueSource(studio.source.server, null, studio.queues, setOf("/b"))
        start.request(BatchStart.selected(listOf(inB)))
        runCurrent()
        assertEquals(listOf("start 6 claude"), studio.server.writes)
        assertEquals(listOf(1L), studio.queues.picked.map { it.number })
    }

    /** As the dialog does it: it closes first. */
    private fun sayYes() {
        val asked = assertNotNull(start.confirming)
        start.dismiss()
        start.confirm(asked)
    }

    @Test
    fun `the yes outlives the dialog, also when the CLI is asked next`() = test(studio = launch(claude, codex)) { studio, _ ->
        studio.select(1, 2, 3, 4)
        for (ask in listOf(false, true)) {
            start.request(selected(studio), ask = ask)
            sayYes()
            assertNull(start.confirming)
            assertNotNull(start.question)
        }
        start.choose(StartChoice(codex))
        runCurrent()
        assertEquals(listOf("start 1,2,3,4 codex"), studio.server.writes)
    }

    @Test
    fun `more than three over all servers need a yes, queueing doesn't`() = test { studio, laptop ->
        studio.select(1, 2)
        laptop.select(1, 2)
        start.request(selected(studio, laptop))
        runCurrent()
        assertEquals(4, start.confirming?.count)
        assertEquals(emptyList(), studio.server.writes)
        start.dismiss()
        runCurrent()
        assertNull(start.confirming)
        assertEquals(emptyList(), studio.server.writes)
        start.request(selected(studio, laptop))
        sayYes()
        runCurrent()
        assertEquals(listOf("start 1,2 claude"), studio.server.writes)
        studio.select(3, 4)
        laptop.select(3, 4)
        start.request(selected(studio, laptop), queue = true)
        assertNull(start.confirming)
        runCurrent()
        assertEquals("start 3,4 claude queue", studio.server.writes.last())
    }

    @Test
    fun `one answer counts for all servers`() = test(launch(claude, codex), launch(claude, codex)) { studio, laptop ->
        studio.select(1)
        laptop.select(1)
        start.request(selected(studio, laptop), queue = true)
        runCurrent()
        assertNotNull(start.question)
        assertTrue(start.queueing)
        assertEquals(emptyList(), studio.server.writes)
        start.choose(StartChoice(codex, "gpt-5.5", "high"))
        runCurrent()
        assertNull(start.question)
        for (side in listOf(studio, laptop)) assertEquals(listOf("start 1 codex gpt-5.5 high queue"), side.server.writes)
    }

    @Test
    fun `the operator can ask to choose where nothing would be asked`() = test(launch(claude), launch(codex)) { studio, laptop ->
        studio.select(1)
        start.request(selected(studio), ask = true)
        assertEquals(listOf(claude), start.question?.providers)
        start.dismiss()
        laptop.select(1)
        assertFalse(BatchStart.asks(selected(studio, laptop)))
        start.request(selected(studio, laptop), ask = true)
        runCurrent()
        assertNull(start.question)
        assertEquals(emptyList(), studio.server.writes)
    }
}
