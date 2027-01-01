package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.UpNextItem
import run.shepherd.android.api.models.UpNextStartError
import run.shepherd.android.api.models.UpNextStartHeld
import run.shepherd.android.api.models.UpNextStartResult
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words

/** The start cases of `UpNextTests.swift` and of `up-next-start.svelte.ts`. */
class StartRulesTest {
    // Which CLI works.

    private fun plan(vararg servers: Launch) = StartRules.plan(servers.withIndex().associate { it.index to it.value })

    private fun go(vararg choices: StartChoice?) = StartPlan.Go(choices.withIndex().associate { it.index to it.value })

    private val both = launch(claude, codex)

    @Test
    fun `one server asks only when there is something to choose`() {
        assertEquals(StartPlan.Ask(StartQuestion(listOf(claude, codex), claude, false)), plan(both))
        assertEquals(go(StartChoice(claude)), plan(launch(claude, codex, skip = true)))
        assertEquals(go(StartChoice(codex)), plan(launch(codex)))
        assertEquals(go(null), plan(launch()))
        assertEquals(go(null), plan(Launch(null, null)), "what couldn't be read is left to the server")
    }

    @Test
    fun `a CLI whose work would be held gives way to the other one`() {
        assertEquals(codex, StartRules.suggested(launch(claude, codex, used = 90.0)))
        assertEquals(claude, StartRules.suggested(launch(claude, codex, used = 10.0)))
        assertEquals(claude, StartRules.suggested(launch(claude, used = 90.0)), "the other one isn't ready")
        assertEquals(codex, StartRules.suggested(launch(claude, codex, default = "codex", used = 90.0)))
        assertEquals(go(StartChoice(codex)), plan(launch(claude, codex, skip = true, used = 90.0)))
    }

    @Test
    fun `several servers are asked about once, and only for what all of them have`() {
        assertEquals(StartPlan.Ask(StartQuestion(listOf(claude, codex), claude, false)), plan(both, launch(claude, codex, skip = true)))
        assertEquals(go(StartChoice(codex), StartChoice(codex)), plan(both, launch(codex)))
        assertEquals(go(StartChoice(claude), StartChoice(codex)), plan(launch(claude), launch(codex)), "nobody had to ask")
        // Nothing in common: each goes its own way.
        assertEquals(go(StartChoice(claude), StartChoice(claude), StartChoice(codex)), plan(both, launch(claude), launch(codex)))
        assertEquals(go(StartChoice(claude), null), plan(both, Launch(null, null)))
        assertNull(StartRules.question(listOf(launch(claude), launch(codex))))
    }

    @Test
    fun `models that one of the servers lacks aren't offered`() {
        fun mythos(vararg has: Boolean) =
            StartRules.question(has.map { on -> both.copy(facts = both.facts!!.let { it.copy(settings = it.settings.copy(mythosAvailable = on)) }) })?.mythosAvailable
        assertEquals(true, mythos(true, true))
        assertEquals(false, mythos(true, false))
    }

    @Test
    fun `more than three at once are asked about`() {
        assertFalse(StartRules.needsConfirmation(3))
        assertTrue(StartRules.needsConfirmation(4))
    }

    // What became of them.

    private fun created(number: Long?, repo: String = "/a", home: Long? = null, homeRepo: String? = null): Session =
        session("s${number ?: home}", repo = repo).copy(issueNumber = number, homeIssueNumber = home, homeIssueRepoPath = homeRepo)

    private fun held(number: Long, repo: String = "/a", reason: HeldReason? = null) = UpNextStartHeld("h$number", repo, number, reason = reason)

    private fun outcome(
        items: List<UpNextItem>,
        created: List<Session> = emptyList(),
        held: List<UpNextStartHeld> = emptyList(),
        errors: List<UpNextStartError> = emptyList(),
    ) = StartRules.outcome(items, UpNextStartResult(created, held, errors))

    private fun List<UpNextItem>.named() = map { "${it.repoPath}#${it.number}" }

    @Test
    fun `all three lists are read, and the worst sets the tone`() {
        val result =
            outcome(
                (1L..5L).map { issue(it) },
                created = listOf(created(1)),
                held = listOf(held(2)),
                errors = listOf(UpNextStartError(3, "busy", "already_in_progress", "TASK-9"), UpNextStartError(4, "no forge"), UpNextStartError(5, "")),
            )
        assertEquals(listOf("/a#1", "/a#2", "/a#3"), result.settled.named())
        assertEquals(listOf("/a#4", "/a#5"), result.failed.named())
        assertEquals(emptyList(), result.unclear)
        val lines =
            listOf(
                words(R.string.native_ios_upnext_pr_started, "TASK-s1"),
                words(R.string.android_newtask_held),
                words(R.string.upnext_already_working, "#3 · TASK-9"),
                words(R.string.android_next_not_started, 4L, "no forge"),
                words(R.string.upnext_start_failed, 1),
            )
        assertEquals(Feedback(lines.joined("\n"), Feedback.Tone.Failed), result.feedback)
    }

    @Test
    fun `several started ones are counted`() {
        val result = outcome(listOf(issue(1), issue(2)), created = listOf(created(1), created(2)))
        assertEquals(Feedback(words(R.string.upnext_started, 2), Feedback.Tone.Done), result.feedback)
        assertEquals(2, result.sessions.size)
    }

    @Test
    fun `why they are held is said when it is the same for all`() {
        fun text(vararg reasons: HeldReason?) =
            outcome(reasons.indices.map { issue(it + 1L) }, held = reasons.mapIndexed { index, reason -> held(index + 1L, reason = reason) }).feedback
        fun warning(id: Int, vararg arguments: Any) = Feedback(words(id, *arguments), Feedback.Tone.Warning)
        assertEquals(warning(R.string.upnext_queued, 2), text(HeldReason.queued, HeldReason.queued))
        assertEquals(warning(R.string.upnext_held_memory, 1), text(HeldReason.memory))
        assertEquals(warning(R.string.upnext_held, 1), text(HeldReason.usage))
        for (other in listOf(text(HeldReason.usage, HeldReason.memory), text(null), text(HeldReason.capacity)))
            assertEquals(warning(R.string.android_newtask_held), other)
    }

    @Test
    fun `a number that was sent once says it alone, however its path is written`() {
        val linked = outcome(listOf(issue(1, "/link")), created = listOf(created(1, "/real")))
        assertEquals(listOf("/link#1"), linked.settled.named())
        val routed = outcome(listOf(issue(1), issue(2)), created = listOf(created(null, "/other", home = 1, homeRepo = "/a")), held = listOf(held(2, "/other")))
        assertEquals(listOf("/a#1", "/a#2"), routed.settled.named())
    }

    private val twins = listOf(issue(7, "/a"), issue(7, "/b"))

    @Test
    fun `equal numbers are told apart by their repository`() {
        val result = outcome(twins, created = listOf(created(7, "/b")), errors = listOf(UpNextStartError(7, "no forge")))
        assertEquals(listOf("/b#7"), result.settled.named())
        assertEquals(listOf("/a#7"), result.failed.named(), "what is left is about the other one")
        val routed = outcome(twins, created = listOf(created(null, "/b", home = 7, homeRepo = "/a")), errors = listOf(UpNextStartError(7, "x")))
        assertEquals(listOf("/a#7"), routed.settled.named(), "its home decides, not where it runs")
    }

    /** /a#7 runs in /b and waits there. Its entry names /b, and the error is about /b#7. */
    @Test
    fun `a held twin isn't told apart by where it runs`() {
        val routed = outcome(twins, held = listOf(held(7, "/b")), errors = listOf(UpNextStartError(7, "no forge")))
        assertEquals(emptyList(), routed.settled + routed.failed)
        assertEquals(twins.named(), routed.unclear.named())
        val other = outcome(twins, created = listOf(created(7, "/b")), held = listOf(held(7, "/b")))
        assertEquals(twins.named(), other.settled.named().sorted(), "what is left is about the other one")
    }

    @Test
    fun `equal numbers of one kind need no telling apart`() {
        assertEquals(twins.named(), outcome(twins, held = listOf(held(7, "/x"), held(7, "/y"))).settled.named())
        assertEquals(twins.named(), outcome(twins, errors = List(2) { UpNextStartError(7, "x") }).failed.named())
    }

    @Test
    fun `what can't be told apart is unclear, never failed`() {
        val mixed = outcome(twins, held = listOf(held(7, "/x")), errors = listOf(UpNextStartError(7, "no forge")))
        assertEquals(emptyList(), mixed.settled + mixed.failed)
        assertEquals(twins.named(), mixed.unclear.named())
        assertEquals(Feedback.Tone.Warning, mixed.feedback.tone)
        // One entry for two that it fits equally.
        assertEquals(twins.named(), outcome(twins, held = listOf(held(7, "/x"))).unclear.named())
    }

    @Test
    fun `an issue the answer leaves out failed only when the rest is accounted for`() {
        val two = listOf(issue(1), issue(2))
        assertEquals(listOf("/a#2"), outcome(two, created = listOf(created(1))).failed.named())
        assertEquals(two.named(), outcome(two).failed.named())
        assertEquals(words(R.string.upnext_start_failed, 2), outcome(two).feedback.text)
        val foreign = outcome(two, created = listOf(created(1), created(null)))
        assertEquals(listOf("/a#2"), foreign.unclear.named())
        assertEquals(listOf("/a#1"), foreign.settled.named())
    }
}
