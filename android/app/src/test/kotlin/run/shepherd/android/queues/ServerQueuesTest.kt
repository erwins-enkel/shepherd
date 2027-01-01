package run.shepherd.android.queues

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
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ComposeSteer
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.HeldQueueEntry
import run.shepherd.android.api.models.HeldQueueInput
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.MergeStep
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextStartError
import run.shepherd.android.api.models.UpNextStartHeld
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written
import run.shepherd.android.task.TaskDraft
import run.shepherd.android.task.repo

/** The queue cases of `QueuesModelCoreTests.swift`, `UpNextTests.swift`, `HeldQueueTests.swift` and `DonePanelTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class ServerQueuesTest {
    private val server = FakeQueues()
    private val live = MutableStateFlow(true)
    private val news = MutableStateFlow(emptyMap<String, Long>())
    private val listed = mutableListOf<Session>()

    private fun test(body: suspend TestScope.(ServerQueues) -> Unit) = runTest {
        val queues = ServerQueues(server, live, news, { listed += it }, backgroundScope)
        runCurrent()
        body(queues)
    }

    private fun TestScope.show(queues: ServerQueues, lens: HerdLens) {
        queues.show(lens)
        runCurrent()
        server.reads.clear()
    }

    private fun TestScope.announce(name: String) {
        news.value += name to (news.value[name] ?: 0) + 1
        runCurrent()
    }

    private fun offers(vararg numbers: Long, etag: String? = null): suspend () -> Versioned<UpNextCachedSnapshot?> = {
        Versioned.New(snapshot(section(numbers.map { issue(it) })), etag)
    }

    private fun ServerQueues.numbers() = recommendations?.sections.orEmpty().flatMap { it.items }.map { it.number }

    // What is read, and when.

    @Test
    fun `only what is on the screen is read`() = test { queues ->
        for (name in listOf("upnext:changed", "held:changed", "session:archived", "post-merge-steps:changed")) announce(name)
        assertEquals(emptyList(), server.reads)
        queues.show(HerdLens.Next)
        runCurrent()
        assertEquals(listOf("upNext compute", "owed", "held", "filter", "facts"), server.reads)
        server.reads.clear()
        announce("session:archived")
        assertEquals(emptyList(), server.reads)
        announce("upnext:changed")
        assertEquals(listOf("upNext"), server.reads, "only the operator makes the server look for newer ones")
        announce("held:changed")
        announce("settings:issue-filter")
        assertEquals(listOf("upNext", "held", "filter"), server.reads)
        announce("diagnostics:status")
        assertEquals("facts", server.reads.removeLast())
        queues.hide(HerdLens.Next)
        announce("upnext:changed")
        announce("post-merge-steps:changed")
        assertEquals(3, server.reads.size)
    }

    @Test
    fun `done and open read their own`() = test { queues ->
        queues.show(HerdLens.Done)
        runCurrent()
        announce("session:recap")
        announce("session:new")
        assertEquals(listOf("upNext", "owed", "finished", "recaps", "recaps", "finished"), server.reads)
        server.reads.clear()
        queues.show(HerdLens.Open)
        queues.hide(HerdLens.Done)
        runCurrent()
        announce("post-merge-steps:changed")
        assertEquals(listOf("upNext", "owed", "owed"), server.reads)
    }

    // The count of what can be merged, which every view shows.

    private fun ready(vararg numbers: Long): suspend () -> Versioned<UpNextCachedSnapshot?> = {
        Versioned.New(snapshot(prs = numbers.map { pr(it) }), null)
    }

    @Test
    fun `every view knows how many can be merged, and only Next has it worked out anew`() = test { queues ->
        assertEquals(0, queues.readyPrs)
        server.upNext = ready(1, 2)
        for (lens in HerdLens.entries - HerdLens.Next) {
            server.reads.clear()
            queues.show(lens)
            runCurrent()
            assertEquals("upNext", server.reads.first())
            queues.hide(lens)
        }
        assertEquals(2, queues.readyPrs)
        show(queues, HerdLens.All)
        server.upNext = ready(1, 2, 3)
        announce("upnext:changed")
        assertEquals(3, queues.readyPrs)
        server.upNext = { offline() }
        announce("upnext:changed")
        assertEquals(3, queues.readyPrs)
    }

    @Test
    fun `Next opened during an unanswered look still has it worked out anew`() = test { queues ->
        val answer = CompletableDeferred<Versioned<UpNextCachedSnapshot?>>()
        server.upNext = { answer.await() }
        queues.show(HerdLens.All)
        runCurrent()
        queues.hide(HerdLens.All)
        queues.show(HerdLens.Next)
        runCurrent()
        assertEquals(listOf("upNext", "owed", "owed", "held", "filter", "facts"), server.reads)
        answer.complete(Versioned.New(snapshot(), null))
        runCurrent()
        assertEquals(listOf("upNext", "owed", "owed", "held", "filter", "facts", "upNext compute"), server.reads)
    }

    @Test
    fun `a failed look for newer ones is made up for in Next only`() = test { queues ->
        server.upNext = { offline() }
        show(queues, HerdLens.Next)
        announce("upnext:changed")
        assertEquals(listOf("upNext compute"), server.reads)
        server.reads.clear()
        queues.hide(HerdLens.Next)
        queues.show(HerdLens.All)
        runCurrent()
        assertEquals(listOf("upNext", "owed"), server.reads)
    }

    @Test
    fun `a view that closes doesn't stop what another one still shows`() = test { queues ->
        val answer = CompletableDeferred<Versioned<UpNextCachedSnapshot?>>()
        queues.show(HerdLens.All)
        server.upNext = { answer.await() }
        queues.show(HerdLens.Done)
        runCurrent()
        announce("upnext:changed")
        queues.hide(HerdLens.Done)
        server.reads.clear()
        answer.complete(Versioned.New(snapshot(), null))
        runCurrent()
        assertEquals(listOf("upNext"), server.reads)
    }

    // The merge train.

    private val plan = TrainPlan("/r/web", "web", listOf(pr(2), pr(3)), otherRepoCount = 0)

    private fun trainTest(base: String? = "main", body: suspend TestScope.(ServerQueues) -> Unit) = test { queues ->
        show(queues, HerdLens.Next)
        queues.askTrain(plan.copy(prs = plan.prs.map { it.copy(baseRefName = base) }))
        body(queues)
    }

    private fun TestScope.startTrain(queues: ServerQueues) {
        queues.startTrain("land them")
        runCurrent()
    }

    @Test
    fun `a train is one session, and can be opened`() = trainTest { queues ->
        assertEquals(emptyList(), server.created, "only asked about")
        queues.startTrain("land them")
        queues.startTrain("land them")
        runCurrent()
        assertEquals(listOf(UpNextPrRules.trainRequest(plan, "main", "land them")), server.created)
        assertEquals("new", queues.started)
        assertEquals(listOf("new"), listed.map { it.id })
        assertNull(queues.train)
    }

    @Test
    fun `a held train waits among the held tasks`() = trainTest { queues ->
        server.create = { Written.Done(CreateSessionResult.Held(HeldTask(held = true, id = "h1", count = 1))) }
        startTrain(queues)
        assertEquals(Feedback(words(R.string.android_newtask_held), Feedback.Tone.Warning), queues.next.feedback)
        assertTrue("held" in server.reads)
        assertNull(queues.train)
        assertNull(queues.started)
    }

    @Test
    fun `a train that didn't start, or may have, says so where it was asked for`() = trainTest { queues ->
        for ((answer, text) in
            listOf(
                Written.Refused(null, "no room") to words(R.string.native_actions_failed, "no room"),
                Written.Offline to words(R.string.native_actions_failed, words(R.string.native_error_offline)),
                Written.Lost to words(R.string.android_plan_unconfirmed),
            )) {
            server.create = { answer }
            startTrain(queues)
            assertEquals(text, queues.next.feedback?.text)
            assertNotNull(queues.train)
            assertNull(queues.started)
        }
        assertEquals(3, server.created.size)
        queues.dismissTrain()
        assertNull(queues.train)
    }

    @Test
    fun `a train being sent keeps its question`() = trainTest { queues ->
        val answer = CompletableDeferred<Written<CreateSessionResult>>()
        server.create = { answer.await() }
        startTrain(queues)
        queues.dismissTrain()
        assertNotNull(queues.train)
        answer.complete(Written.Offline)
        runCurrent()
    }

    @Test
    fun `without a target it starts from the default branch, or not at all`() = trainTest(base = null) { queues ->
        server.branch = { offline() }
        startTrain(queues)
        assertEquals(emptyList(), server.created)
        assertEquals(
            words(R.string.native_actions_failed, words(R.string.native_error_offline)),
            queues.next.feedback?.text,
        )
        server.branch = { "trunk" }
        startTrain(queues)
        assertEquals(listOf("trunk"), server.created.map { it.baseBranch })
    }

    @Test
    fun `a list stays up to date when what was open beside it closes`() = test { queues ->
        show(queues, HerdLens.Done)
        show(queues, HerdLens.Done)
        queues.hide(HerdLens.Done)
        announce("session:recap")
        assertEquals(listOf("recaps"), server.reads)
        live.value = false
        runCurrent()
        live.value = true
        runCurrent()
        queues.refresh()
        runCurrent()
        assertEquals(listOf("recaps") + List(2) { listOf("upNext", "owed", "finished", "recaps") }.flatten(), server.reads)
        queues.hide(HerdLens.Done)
        announce("session:recap")
        assertEquals(9, server.reads.size)
    }

    @Test
    fun `recommendations that were never worked out are known to be missing`() = test { queues ->
        server.upNext = { Versioned.New(null, null) }
        assertFalse(queues.upNext.loaded)
        show(queues, HerdLens.Next)
        assertTrue(queues.upNext.loaded)
        assertNull(queues.upNext.value)
        // The same answer again leaves it at that.
        server.upNext = { Versioned.Same }
        announce("upnext:changed")
        assertNull(queues.upNext.value)
        server.upNext = offers(1)
        announce("upnext:changed")
        assertEquals(listOf(1L), queues.numbers())
    }

    @Test
    fun `the version that is here is named, and stays when it is the same`() = test { queues ->
        server.upNext = offers(1, etag = "v1")
        show(queues, HerdLens.Next)
        server.upNext = { Versioned.Same }
        announce("upnext:changed")
        assertEquals(listOf("upNext v1"), server.reads)
        assertEquals(listOf(1L), queues.numbers())
    }

    @Test
    fun `changes during a read lead to one more`() = test { queues ->
        val answer = CompletableDeferred<Unit>()
        server.upNext = { answer.await().let { Versioned.New(snapshot(section(listOf(issue(1)))), null) } }
        queues.show(HerdLens.Next)
        runCurrent()
        repeat(3) { announce("upnext:changed") }
        assertEquals(1, server.reads.count { it.startsWith("upNext") })
        server.upNext = offers(2)
        answer.complete(Unit)
        runCurrent()
        assertEquals(2, server.reads.count { it.startsWith("upNext") })
        assertEquals(listOf(2L), queues.numbers())
    }

    @Test
    fun `a failed read keeps what is there, and the next one clears the problem`() = test { queues ->
        server.upNext = offers(1)
        show(queues, HerdLens.Next)
        server.upNext = { offline() }
        announce("upnext:changed")
        assertEquals(ServerProblem.Unreachable, queues.upNext.problem)
        assertEquals(listOf(1L), queues.numbers())
        server.upNext = offers(2)
        announce("upnext:changed")
        assertNull(queues.upNext.problem)
        assertEquals(listOf(2L), queues.numbers())
    }

    @Test
    fun `a lost connection that is back reads what is on the screen`() = test { queues ->
        show(queues, HerdLens.Open)
        live.value = false
        runCurrent()
        assertFalse(queues.live)
        assertEquals(emptyList(), server.reads)
        live.value = true
        runCurrent()
        assertEquals(listOf("upNext", "owed"), server.reads)
    }

    @Test
    fun `pulling down asks for new recommendations, and says when that failed`() = test { queues ->
        show(queues, HerdLens.Next)
        queues.refresh()
        assertTrue(queues.refreshing)
        runCurrent()
        assertEquals(listOf("recompute", "upNext", "owed", "held", "filter", "facts"), server.reads)
        assertFalse(queues.refreshing)
        queues.hide(HerdLens.Next)
        show(queues, HerdLens.Done)
        queues.refresh()
        runCurrent()
        assertEquals(listOf("upNext", "owed", "finished", "recaps"), server.reads)
        show(queues, HerdLens.Next)
        server.upNext = offers(1)
        server.recompute = { offline() }
        queues.refresh()
        runCurrent()
        assertEquals(ServerProblem.Unreachable, queues.upNext.problem, "the list itself could be read")
        assertEquals(listOf(1L), queues.numbers())
        server.recompute = {}
        queues.refresh()
        runCurrent()
        assertNull(queues.upNext.problem)
    }

    // Starting issues.

    private fun answer(created: List<Session> = emptyList(), held: List<UpNextStartHeld> = emptyList(), errors: List<UpNextStartError> = emptyList()) =
        Written.Done(UpNextStartResult(created, held, errors))

    @Test
    fun `a started issue leaves the list at once and its session joins the herd`() = test { queues ->
        server.upNext = offers(1, 2)
        show(queues, HerdLens.Next)
        queues.issue.open(issue(1))
        queues.start(listOf(issue(1)), null)
        queues.start(listOf(issue(1)), null)
        runCurrent()
        assertEquals(listOf("start 1"), server.writes)
        assertEquals(listOf(2L), queues.numbers())
        assertEquals(1, queues.recommendations?.sections?.single()?.totalCount)
        assertEquals(listOf("new"), listed.map { it.id })
        assertEquals("new", queues.started)
        assertNull(queues.issue.item)
        // The server still lists it until it has looked again.
        announce("upnext:changed")
        assertEquals(listOf(2L), queues.numbers())
        server.upNext = offers(2)
        announce("upnext:changed")
        // It comes back later because its session ended.
        server.upNext = offers(1, 2)
        announce("upnext:changed")
        assertEquals(listOf(1L, 2L), queues.numbers())
    }

    @Test
    fun `an issue the server keeps listing comes back`() = test { queues ->
        server.upNext = offers(1)
        show(queues, HerdLens.Next)
        queues.start(listOf(issue(1)), null)
        runCurrent()
        assertEquals(emptyList(), queues.numbers())
        advanceTimeBy(120_001)
        assertEquals(listOf(1L), queues.numbers())
    }

    @Test
    fun `an issue that didn't start stays and says why`() = test { queues ->
        server.upNext = offers(1)
        show(queues, HerdLens.Next)
        for ((answer, text) in
            listOf(
                Written.Lost to words(R.string.android_plan_unconfirmed),
                Written.Refused(null, "no") to words(R.string.android_next_not_started, 1L, "no"),
                answer(errors = listOf(UpNextStartError(1, "no forge"))) to words(R.string.android_next_not_started, 1L, "no forge"),
                answer() to words(R.string.upnext_start_failed, 1),
            )) {
            server.start = { answer }
            queues.start(listOf(issue(1)), null)
            runCurrent()
            assertEquals(text, queues.next.feedback?.text)
            assertEquals(listOf(1L), queues.numbers())
        }
        assertEquals(emptyList(), listed)
        assertNull(queues.started)
    }

    @Test
    fun `an opened issue doesn't show what became of another`() = test { queues ->
        server.start = { Written.Lost }
        queues.open(issue(1))
        queues.start(listOf(issue(1)), null)
        runCurrent()
        assertNotNull(queues.next.feedback)
        queues.open(issue(2))
        assertNull(queues.next.feedback)
        // One that is on its way still gets to say how it ended.
        val answer = CompletableDeferred<Written<UpNextStartResult>>()
        server.start = { answer.await() }
        queues.start(listOf(issue(2)), null)
        runCurrent()
        queues.open(issue(3))
        assertTrue(queues.next.busy)
        answer.complete(Written.Lost)
        runCurrent()
        assertNotNull(queues.next.feedback)
    }

    @Test
    fun `a held or already running issue leaves the list without a session to open`() = test { queues ->
        server.upNext = offers(1, 2)
        show(queues, HerdLens.Next)
        server.start = { answer(held = listOf(UpNextStartHeld("h", "/a", 1))) }
        queues.start(listOf(issue(1)), null)
        runCurrent()
        assertTrue("held" in server.reads)
        assertEquals(Feedback(words(R.string.android_newtask_held), Feedback.Tone.Warning), queues.next.feedback)
        server.start = { answer(errors = listOf(UpNextStartError(2, "busy", "already_in_progress", "TASK-3"))) }
        queues.start(listOf(issue(2)), null)
        runCurrent()
        assertEquals(words(R.string.upnext_already_working, "#2 · TASK-3"), queues.next.feedback?.text)
        assertEquals(emptyList(), queues.numbers())
        assertNull(queues.started)
    }

    private fun ServerQueues.select(vararg numbers: Long) = numbers.forEach { toggle(issue(it)) }

    private fun ServerQueues.chosen() = picked.map { it.number }

    @Test
    fun `what is selected stays only while it is listed`() = test { queues ->
        server.upNext = offers(1, 2)
        show(queues, HerdLens.Next)
        queues.select(1, 2)
        assertEquals(listOf(1L, 2L), queues.chosen())
        server.upNext = { offline() }
        announce("upnext:changed")
        assertEquals(listOf(1L, 2L), queues.chosen())
        server.upNext = offers(2)
        announce("upnext:changed")
        server.upNext = offers(1, 2)
        announce("upnext:changed")
        assertEquals(listOf(2L), queues.chosen(), "one that comes back isn't selected again")
        queues.select(2)
        assertEquals(emptyList(), queues.chosen())
    }

    @Test
    fun `each issue leaves the list and the selection by what became of it`() = test { queues ->
        server.upNext = offers(1, 2, 3, 4)
        show(queues, HerdLens.Next)
        queues.select(1, 2, 3, 4)
        server.start = {
            answer(listOf(session("s1").copy(issueNumber = 1)), listOf(UpNextStartHeld("h", "/a", 2)), listOf(UpNextStartError(3, "no"), UpNextStartError(99, "?")))
        }
        queues.start(queues.picked, StartChoice(AgentProvider.codex), queue = true)
        runCurrent()
        assertEquals(listOf("start 1,2,3,4 codex queue"), server.writes)
        assertEquals(listOf(3L, 4L), queues.numbers())
        assertEquals(listOf(3L), queues.chosen(), "nobody knows about 4")
        assertEquals(setOf("held", "upNext"), server.reads.toSet())
        assertEquals("s1", queues.started)
        assertEquals(listOf("s1"), listed.map { it.id })
    }

    @Test
    fun `a start nobody confirmed hides nothing and keeps the selection`() = test { queues ->
        server.upNext = offers(1, 2)
        show(queues, HerdLens.Next)
        queues.select(1, 2)
        server.start = { Written.Lost }
        queues.start(queues.picked, null)
        runCurrent()
        assertEquals(Feedback(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning), queues.next.feedback)
        assertEquals(listOf(1L, 2L), queues.numbers())
        assertEquals(listOf(1L, 2L), queues.chosen())
        assertEquals(setOf("held", "upNext"), server.reads.toSet())
        assertEquals(1, server.writes.size)
    }

    @Test
    fun `an issue starts with a steer as its prompt and its whole text`() = test { queues ->
        server.upNext = offers(1)
        show(queues, HerdLens.Next)
        queues.select(1)
        val steer = ComposeSteer("s", "Plan", " plan it ", inSteerBar = false, onIssues = true, agentProviders = listOf(AgentProvider.codex))
        queues.startWith(steer)
        queues.open(issue(1))
        queues.startWith(steer)
        runCurrent()
        assertEquals(emptyList(), server.created, "its text isn't there yet")
        server.create = { Written.Refused(null, "no room") }
        queues.startWith(steer)
        runCurrent()
        assertNotNull(queues.issue.item, "a failure stays where it was asked for")
        assertEquals(words(R.string.native_actions_failed, "no room"), queues.next.feedback?.text)
        server.create = { Written.Done(CreateSessionResult.Created(session("new"))) }
        queues.startWith(steer.copy(agentProviders = listOf(AgentProvider.codex, AgentProvider.claude)))
        runCurrent()
        val ref = IssueRef(1, "https://example.test/1", "Task", "body")
        val first = CreateSessionRequest("/a", "trunk", "plan it", agentProvider = AgentProvider.codex, force = true, issueRef = ref)
        assertEquals(listOf(first, first.copy(agentProvider = null)), server.created)
        assertEquals("new", queues.started)
        assertNull(queues.issue.item)
        assertEquals(emptyList(), queues.numbers() + queues.chosen())
    }

    @Test
    fun `nothing is sent without a connection`() = test { queues ->
        live.value = false
        runCurrent()
        queues.start(listOf(issue(1)), null)
        queues.spawn(entry)
        queues.discard(entry)
        queues.restore(session("s1"))
        queues.tick(record(), "a", true)
        queues.dismiss(record())
        runCurrent()
        assertEquals(emptyList(), server.writes)
    }

    // Held tasks.

    private val entry = HeldQueueEntry("h1", "/a", HeldQueueInput("/a", "main", "do it"), 1)

    @Test
    fun `held tasks are read again instead of being taken off here`() = test { queues ->
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        queues.spawn(entry)
        runCurrent()
        assertEquals(listOf("held"), server.reads)
        assertEquals(listOf(entry), queues.held.value, "the server still has it")
        assertEquals(listOf("new"), listed.map { it.id })
        server.held = emptyList()
        queues.discard(entry)
        runCurrent()
        assertEquals(emptyList(), queues.held.value)
        assertEquals(listOf("spawn h1", "discard h1"), server.writes)
    }

    @Test
    fun `a held task that can't start stays and says so`() = test { queues ->
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        server.begin = { Written.Refused(null, "no room") }
        queues.spawn(entry)
        runCurrent()
        assertEquals(words(R.string.topbar_held_spawn_failed), queues.holding.feedback?.text)
        assertEquals(listOf(entry), queues.held.value)
    }

    @Test
    fun `an edited task is sent whole, and read again`() = test { queues ->
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        queues.edit(entry)
        runCurrent()
        assertEquals(listOf("main", "trunk"), queues.editing?.branches?.branches)
        queues.editing!!.let { it.change(it.draft.copy(prompt = "do it well")) }
        // Something else changed it meanwhile.
        server.held = listOf(entry.copy(input = entry.input.copy(images = listOf("/new.png"))))
        announce("held:changed")
        server.reads.clear()
        queues.saveEdit()
        runCurrent()
        assertEquals(listOf(CreateSessionRequest("/a", "main", "do it well", images = listOf("/new.png"))), server.updated)
        assertNull(queues.editing)
        assertNull(queues.holding.feedback)
        assertEquals(listOf("held"), server.reads)
    }

    @Test
    fun `an edit that fails keeps what was typed, one that comes too late says so`() = test { queues ->
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        queues.edit(entry)
        queues.editing!!.let { it.change(it.draft.copy(prompt = "typed")) }
        for (answer in listOf(Written.Refused(null, "no"), Written.Offline, Written.Lost)) {
            server.update = { answer }
            queues.saveEdit()
            runCurrent()
            assertEquals("typed", queues.editing?.draft?.prompt)
            assertNotNull(queues.holding.feedback)
        }
        queues.leaveEdit()
        assertNull(queues.editing)
        queues.edit(entry)
        assertEquals("typed", queues.editing?.draft?.prompt, "closing the sheet isn't giving up")
        server.held = emptyList()
        server.update = { Written.Done(false) }
        queues.saveEdit()
        runCurrent()
        assertNull(queues.editing)
        assertEquals(Feedback(words(R.string.android_held_gone), Feedback.Tone.Warning), queues.holding.feedback)
        assertEquals(emptyList(), queues.held.value)
        queues.edit(entry)
        queues.editing!!.let { it.change(it.draft.copy(prompt = "typed")) }
        queues.giveUpEdit()
        queues.edit(entry)
        assertEquals("do it", queues.editing?.draft?.prompt)
    }

    private fun entry(change: HeldQueueInput.() -> HeldQueueInput) = entry.copy(input = entry.input.change())

    private fun ServerQueues.type(change: HeldDraft.() -> HeldDraft) = editing!!.let { it.change(it.draft.change()) }

    @Test
    fun `a sheet closed without a change shows the task as it is now`() = test { queues ->
        queues.edit(entry)
        queues.leaveEdit()
        queues.edit(entry { copy(prompt = "from the web") })
        assertEquals("from the web", queues.editing?.draft?.prompt)
        assertNull(queues.holding.feedback)
    }

    @Test
    fun `what was typed goes on top of what was changed elsewhere`() = test { queues ->
        queues.edit(entry)
        queues.type { copy(model = "opus") }
        queues.leaveEdit()
        val now = entry { copy(prompt = "from the web", baseBranch = "trunk") }
        queues.edit(now)
        assertEquals(HeldRules.draft(now.input).copy(model = "opus"), queues.editing?.draft)
        assertNull(queues.holding.feedback)
        queues.saveEdit()
        runCurrent()
        assertEquals(listOf("from the web" to "opus"), server.updated.map { it.prompt to it.model })
    }

    @Test
    fun `a change elsewhere reaches an open sheet before it is saved`() = test { queues ->
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        queues.edit(entry)
        queues.type { copy(model = "opus") }
        server.held = listOf(entry { copy(prompt = "from the web") })
        announce("held:changed")
        queues.saveEdit()
        runCurrent()
        assertEquals(listOf("from the web" to "opus"), server.updated.map { it.prompt to it.model })
    }

    @Test
    fun `the same thing changed in both places is said before it is overwritten`() = test { queues ->
        val changed = Feedback(words(R.string.android_held_changed), Feedback.Tone.Warning)
        server.held = listOf(entry)
        show(queues, HerdLens.Next)
        queues.edit(entry)
        queues.type { copy(prompt = "typed") }
        server.held = listOf(entry { copy(prompt = "from the web") })
        announce("held:changed")
        queues.saveEdit()
        runCurrent()
        assertEquals(changed, queues.holding.feedback)
        assertEquals("typed", queues.editing?.draft?.prompt)
        assertEquals(emptyList(), server.updated)
        // The operator knows now.
        queues.saveEdit()
        runCurrent()
        assertEquals(listOf("typed"), server.updated.map { it.prompt })
        // The same when the sheet was closed in between.
        queues.edit(entry)
        queues.type { copy(prompt = "typed") }
        queues.leaveEdit()
        // And it is said every time.
        repeat(2) {
            queues.edit(entry { copy(prompt = "from the web") })
            assertEquals(changed, queues.holding.feedback)
            assertEquals("typed", queues.editing?.draft?.prompt)
            queues.leaveEdit()
        }
        // Until nothing is replaced any more.
        queues.edit(entry { copy(prompt = "from the web") })
        queues.type { copy(prompt = "from the web", model = "opus") }
        queues.leaveEdit()
        queues.edit(entry { copy(prompt = "from the web") })
        assertNull(queues.holding.feedback)
        assertEquals("opus", queues.editing?.draft?.model)
    }

    @Test
    fun `another repository starts from its own default branch`() = test { queues ->
        queues.edit(entry)
        runCurrent()
        val edit = queues.editing!!
        assertEquals("main", edit.draft.branch, "the task's own, not the default")
        edit.pick(repo("b"))
        assertEquals("/repos/b" to "", edit.draft.let { it.repo to it.branch })
        runCurrent()
        assertEquals("trunk", edit.draft.branch)
        server.branches = { offline() }
        edit.pick(repo("x").copy(path = "/link", realPath = "/a"))
        runCurrent()
        assertEquals("/a" to "main", edit.draft.let { it.repo to it.branch }, "its own, written in another way")
        assertTrue(edit.branchesFailed)
    }

    // The filter.

    private val filter =
        IssueFilterSettings(
            IssueFilterSettings.Scope.mine,
            IssueFilterSettings.Forks.all,
            emptyList(),
            hideActive = false,
            hideSubIssues = false,
            hideBlocked = false,
        )

    @Test
    fun `a changed filter shows at once and goes back when it isn't saved`() = test { queues ->
        server.filter = filter
        show(queues, HerdLens.Next)
        val all = filter.copy(scope = IssueFilterSettings.Scope.all)
        val answer = CompletableDeferred<Written<IssueFilterSettings?>>()
        server.save = { answer.await() }
        queues.filter(all)
        runCurrent()
        assertEquals(all, queues.filter)
        answer.complete(Written.Refused(null, "no"))
        runCurrent()
        assertEquals(filter, queues.filter)
        assertEquals(words(R.string.upnext_filter_save_failed), queues.filtering.feedback?.text)
        server.save = { Written.Done(all) }
        queues.filter(all)
        runCurrent()
        assertEquals(all, queues.filter)
    }

    @Test
    fun `a changed exception shows at once and ends as the server has it`() = test { queues ->
        val before = filter.copy(repoOverrides = mapOf("/b" to "all"))
        server.filter = before
        show(queues, HerdLens.Next)
        val hidden = before.copy(repoOverrides = mapOf("/b" to "all", "/a" to "hide"))
        val answer = CompletableDeferred<Written<IssueFilterSettings?>>()
        server.save = { answer.await() }
        queues.filter(hidden)
        runCurrent()
        assertEquals(hidden, queues.filter)
        answer.complete(Written.Refused(null, "no"))
        runCurrent()
        assertEquals(before, queues.filter)
        assertEquals(words(R.string.upnext_filter_save_failed), queues.filtering.feedback?.text)
        val stored = before.copy(repoOverrides = mapOf("/b" to "all", "/real/a" to "hide"))
        server.save = { Written.Done(stored) }
        queues.filter(hidden)
        runCurrent()
        assertEquals(stored, queues.filter)
    }

    @Test
    fun `the filter alone is read while a screen uses it`() = test { queues ->
        server.filter = filter
        assertTrue(queues.filterLoading)
        queues.showFilter()
        runCurrent()
        assertEquals(listOf("filter"), server.reads)
        assertEquals(filter to false, queues.filter to queues.filterLoading)
        server.reads.clear()
        announce("settings:issue-filter")
        assertEquals(listOf("filter"), server.reads)
        server.reads.clear()
        queues.hideFilter()
        announce("settings:issue-filter")
        assertEquals(emptyList(), server.reads)
    }

    @Test
    fun `a server without the filter offers none`() = test { queues ->
        show(queues, HerdLens.Next)
        assertNull(queues.filter)
        queues.filter(filter)
        runCurrent()
        assertEquals(emptyList(), server.writes)
    }

    // Finished sessions.

    @Test
    fun `a session that comes back joins the herd and leaves the finished ones`() = test { queues ->
        server.finished = { Versioned.New(listOf(session("s1")), "v1") }
        show(queues, HerdLens.Done)
        server.finished = { Versioned.New(emptyList(), "v2") }
        queues.restore(session("s1"))
        runCurrent()
        assertEquals(listOf("new"), listed.map { it.id })
        assertEquals(listOf("finished v1"), server.reads)
        assertEquals(emptyList(), queues.finished.value)
        assertNotNull(queues.restoring.feedback)
        server.begin = { Written.Refused("branch_gone", "x") }
        queues.restore(session("s2"))
        runCurrent()
        assertEquals(words(R.string.restore_branch_gone), queues.restoring.feedback?.text)
        assertEquals("s2", queues.restored, "only its own page says so")
    }

    // What is owed.

    private fun record(id: String = "s1", cleared: Long? = null, done: Long? = null) =
        PostMergeSteps(id, "TASK-1", "/a", 1, "x", listOf(MergeStep("a", "do", true, done)), null, null, 1, 1, cleared)

    @Test
    fun `a ticked step is what the server says it is`() = test { queues ->
        server.owed = { listOf(record(), record("gone", cleared = 5)) }
        show(queues, HerdLens.Open)
        assertEquals(listOf("s1"), queues.records.map { it.sessionId })
        server.done = { Written.Refused(null, "no") }
        queues.tick(record(), "a", true)
        runCurrent()
        assertEquals(words(R.string.native_actions_failed, "no"), queues.settling.feedback?.text)
        assertNull(queues.records.single().steps.single().doneAt)
        server.done = { Written.Done(Unit) }
        server.owed = { listOf(record(done = 9)) }
        queues.tick(record(), "a", true)
        runCurrent()
        assertEquals(9L, queues.records.single().steps.single().doneAt)
        server.owed = { emptyList() }
        queues.dismiss(record())
        runCurrent()
        assertEquals(emptyList(), queues.records)
        assertEquals(listOf("tick s1 a true", "tick s1 a true", "dismiss s1"), server.writes)
    }

    /** Another server with [records] owed. */
    private fun TestScope.other(records: suspend () -> List<PostMergeSteps>): ServerQueues =
        ServerQueues(FakeQueues().apply { owed = records }, live, news, {}, backgroundScope)

    @Test
    fun `what is owed is counted over all servers, and in the picked repository`() = test { queues ->
        server.owed = { listOf(record(), record("gone", cleared = 5), record("s2").copy(repoPath = "/b")) }
        val other = other { listOf(record("s3").copy(repoPath = "/elsewhere/a")) }
        show(queues, HerdLens.Open)
        show(other, HerdLens.Open)
        assertEquals(3, owedCount(listOf(queues, other), null))
        assertEquals(2, owedCount(listOf(queues, other), "a"))
        assertEquals(1, owedCount(listOf(queues, other), "b"))
        assertEquals(0, owedCount(listOf(queues, other), "c"))
    }

    @Test
    fun `nothing owed is only said once every server was read`() = test { queues ->
        val answer = CompletableDeferred<Unit>()
        val other = other { answer.await().let { emptyList() } }
        assertNull(owedCount(listOf(queues), null))
        show(queues, HerdLens.Open)
        show(other, HerdLens.Open)
        assertEquals(0, owedCount(listOf(queues), null))
        assertNull(owedCount(listOf(queues, other), null))
        answer.complete(Unit)
        runCurrent()
        assertEquals(0, owedCount(listOf(queues, other), null))
    }

    @Test
    fun `a failed read leaves the count open until the next good one`() = test { queues ->
        server.owed = { listOf(record()) }
        show(queues, HerdLens.Open)
        assertEquals(1, owedCount(listOf(queues), null))
        server.owed = { offline() }
        announce("post-merge-steps:changed")
        assertNull(owedCount(listOf(queues), null))
        server.owed = { listOf(record(), record("s2")) }
        queues.owed.read()
        runCurrent()
        assertEquals(2, owedCount(listOf(queues), null))
    }

    @Test
    fun `every view keeps the count of what is owed up to date`() = test { queues ->
        for (lens in HerdLens.entries) {
            server.owed = { listOf(record()) }
            show(queues, lens)
            assertEquals(1, owedCount(listOf(queues), null), lens.name)
            server.owed = { listOf(record(), record("s2")) }
            announce("post-merge-steps:changed")
            assertEquals(listOf("owed"), server.reads, lens.name)
            assertEquals(2, owedCount(listOf(queues), null), lens.name)
            queues.hide(lens)
        }
    }

    private fun owedTest(body: suspend TestScope.(ServerQueues) -> Unit) = test { queues ->
        server.owed = { listOf(record()) }
        show(queues, HerdLens.Open)
        body(queues)
    }

    private fun TestScope.handOff(queues: ServerQueues, archived: Boolean) {
        queues.handOff(record(), archived)
        runCurrent()
    }

    @Test
    fun `a live session gets its steps, once`() = owedTest { queues ->
        queues.handOff(record(), archived = false)
        queues.handOff(record(), archived = false)
        runCurrent()
        assertEquals(listOf("hand off s1"), server.writes)
        assertEquals("s1", queues.handedOff)
        assertEquals("s1", queues.handled)
        assertEquals(Feedback(words(R.string.android_owed_sent, "TASK-1"), Feedback.Tone.Done), queues.settling.feedback)
        assertEquals(emptyList(), listed)
    }

    @Test
    fun `an archived session comes back first`() = owedTest { queues ->
        handOff(queues, archived = true)
        assertEquals(listOf("restore s1", "hand off s1"), server.writes)
        assertEquals(listOf("new"), listed.map { it.id })
        assertEquals("s1", queues.handedOff)
    }

    @Test
    fun `nothing is sent to a session that can't come back`() = owedTest { queues ->
        server.begin = { Written.Refused("branch_gone", "x") }
        handOff(queues, archived = true)
        assertEquals(listOf("restore s1"), server.writes)
        assertEquals(words(R.string.restore_branch_gone), queues.settling.feedback?.text)
        assertEquals(setOf("s1"), queues.lost)
        assertNull(queues.handedOff)
        server.begin = { Written.Done(session("s1")) }
        handOff(queues, archived = true)
        assertEquals(emptySet(), queues.lost, "no second way to the same steps")
    }

    @Test
    fun `a session that may be back isn't given up`() = owedTest { queues ->
        for (answer in listOf(Written.Refused("in_progress", "x"), Written.Refused("not_archived", "x"), Written.Lost, Written.Offline)) {
            server.begin = { answer }
            handOff(queues, archived = true)
            assertNotNull(queues.settling.feedback)
        }
        assertEquals(List(4) { "restore s1" }, server.writes)
        assertEquals(emptySet(), queues.lost)
    }

    @Test
    fun `steps that didn't arrive say how far they got`() = owedTest { queues ->
        val unreached = words(R.string.owed_handoff_failed, "TASK-1")
        for ((answer, text) in
            listOf(
                Written.Refused("not_delivered", "x") to unreached,
                Written.Refused("session_not_live", "x") to unreached,
                Written.Refused("reply_pasted_not_submitted", "x") to words(R.string.android_owed_pasted, "TASK-1"),
                Written.Refused("nothing_open", "x") to words(R.string.owed_frozen_cleared_note),
                Written.Lost to words(R.string.android_plan_unconfirmed),
                Written.Offline to words(R.string.native_actions_failed, words(R.string.native_error_offline)),
            )) {
            server.handOff = { answer }
            server.reads.clear()
            handOff(queues, archived = false)
            assertEquals(text, queues.settling.feedback?.text)
            assertEquals(listOf("owed"), server.reads)
            assertNull(queues.handedOff)
        }
        server.handOff = { Written.Offline }
        handOff(queues, archived = true)
        assertEquals(unreached, queues.settling.feedback?.text, "it is back, only without the steps")
        assertEquals(listOf("new"), listed.map { it.id })
    }

    @Test
    fun `a new task gets the steps from the server and no autopilot`() = owedTest { queues ->
        queues.newTask(record())
        runCurrent()
        assertEquals(OwedWay.NewTask(TaskDraft(prompt = "do the steps", repo = "/a", autopilot = false)), queues.onward)
        queues.wentOn()
        for ((answer, text) in
            listOf(
                Written.Refused("nothing_open", "x") to R.string.owed_frozen_cleared_note,
                Written.Refused(null, "x") to R.string.owed_new_task_failed,
                Written.Lost to R.string.owed_new_task_failed,
            )) {
            server.prompt = { answer }
            queues.newTask(record())
            runCurrent()
            assertEquals(words(text), queues.settling.feedback?.text)
            assertNull(queues.onward)
        }
        // Who has left by then isn't taken there.
        val late = CompletableDeferred<Written<String>>()
        server.prompt = { late.await() }
        queues.newTask(record())
        runCurrent()
        queues.hide(HerdLens.Open)
        late.complete(Written.Done("x"))
        runCurrent()
        assertNull(queues.onward)
        assertEquals(emptyList(), server.writes)
    }

    @Test
    fun `an archived session opens in Done if it is there`() = owedTest { queues ->
        queues.openDone(record())
        runCurrent()
        assertEquals(words(R.string.owed_open_done_failed, "TASK-1"), queues.settling.feedback?.text)
        assertNull(queues.onward)
        server.finished = { Versioned.New(listOf(session("s1")), null) }
        queues.openDone(record())
        runCurrent()
        assertEquals(OwedWay.Finished("s1"), queues.onward)
    }
}
