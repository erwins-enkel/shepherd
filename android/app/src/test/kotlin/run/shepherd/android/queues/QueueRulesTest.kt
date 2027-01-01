package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.descriptors.elementNames
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.HeldQueueInput
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.api.models.IssueFilterSettingsPatch
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.RecapState
import run.shepherd.android.api.models.RecapVerdict
import run.shepherd.android.api.models.SessionContinuation
import run.shepherd.android.api.models.SessionContinuationFrom
import run.shepherd.android.api.models.UpNextFilterStats
import run.shepherd.android.api.models.UpNextFilterStatsHiddenBy
import run.shepherd.android.api.models.UpNextFilterStatsOptionCounts
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.task.repo

/** The rules of `IOSUpNextFilterTests.swift`, `DonePanelTests.swift` and `HeldQueueTests.swift`. */
class QueueRulesTest {
    private fun filter(scope: Scope = Scope.all, forks: Forks = Forks.all, labels: List<String> = emptyList()) =
        IssueFilterSettings(scope, forks, labels, hideActive = false, hideSubIssues = false, hideBlocked = false)

    private val stats =
        UpNextFilterStats(
            5,
            UpNextFilterStatsHiddenBy(2, 0, 1, 2),
            mapOf("/a" to 3, "/f" to 2),
            UpNextFilterStatsOptionCounts(emptyMap(), emptyMap()),
        )

    @Test
    fun `each rule that hides something has a chip`() {
        assertEquals(
            listOf(
                words(R.string.upnext_filter_chip_scope_mine),
                words(R.string.upnext_filter_chip_forks_hide),
                words(R.string.upnext_filter_chip_label, "wip"),
            ),
            IssueFilterRules.chips(filter(Scope.mine, Forks.hide, listOf("wip"))),
        )
        assertTrue(IssueFilterRules.chips(filter()).isEmpty())
    }

    @Test
    fun `what was hidden is counted for the picked repository, its reasons only for all`() {
        assertEquals(5, IssueFilterRules.hidden(stats, emptySet()))
        assertEquals(3, IssueFilterRules.hidden(stats, setOf("/a", "/x")))
        assertEquals(0, IssueFilterRules.hidden(stats, setOf("/other")))
        assertEquals(0, IssueFilterRules.hidden(null, emptySet()))
        assertEquals(
            listOf(
                words(R.string.upnext_filter_empty_by_scope, 2L),
                words(R.string.upnext_filter_empty_by_labels, 1L),
                words(R.string.upnext_filter_empty_by_repo, 2L),
            ),
            IssueFilterRules.reasons(listOf(stats, null), picked = false),
        )
        assertTrue(IssueFilterRules.reasons(listOf(stats), picked = true).isEmpty())
    }

    @Test
    fun `labels compare without upper and lower case`() {
        val items = listOf(issue(1, labels = listOf("Bug", "shepherd:priority")), issue(2, labels = listOf("bug")))
        val all = snapshot(section(items))
        assertEquals(listOf("BUG", "WIP"), IssueFilterRules.labelOptions(all, listOf("WIP", "BUG")))
        assertEquals(listOf("Bug"), IssueFilterRules.labelOptions(all, emptyList()))
        val rules = filter(labels = listOf("wip"))
        assertEquals(emptyList(), IssueFilterRules.toggled(rules, "WIP").hiddenLabels)
        assertEquals(listOf("wip", "bug"), IssueFilterRules.toggled(rules, "bug").hiddenLabels)
    }

    @Test
    fun `issues of a fork say whose they are`() {
        val own = issue(1, label = "fork").copy(fromFork = true, mine = true)
        val theirs = own.copy(number = 2, mine = false)
        assertEquals(words(R.string.upnext_filter_tag_fork), IssueFilterRules.forkTag(own))
        assertEquals(words(R.string.upnext_filter_tag_upstream), IssueFilterRules.forkTag(theirs))
        assertNull(IssueFilterRules.forkTag(issue(3)))
        assertEquals(listOf("fork"), IssueFilterRules.forkRepos(snapshot(section(listOf(own, theirs, issue(3))))))
    }

    @Test
    fun `only what changed is sent`() {
        val before = filter(Scope.mine, Forks.own, listOf("wip"))
        assertEquals(
            IssueFilterSettingsPatch(scope = IssueFilterSettingsPatch.Scope.all),
            IssueFilterRules.patch(before, before.copy(scope = Scope.all)),
        )
        assertEquals(
            IssueFilterSettingsPatch(hideActive = true, hideSubIssues = true, hideBlocked = true),
            IssueFilterRules.patch(before, before.copy(hideActive = true, hideSubIssues = true, hideBlocked = true)),
        )
        val reset = IssueFilterRules.reset(before)
        assertEquals(filter(Scope.mine_unassigned), reset)
        assertEquals(
            IssueFilterSettingsPatch(
                scope = IssueFilterSettingsPatch.Scope.mine_unassigned,
                forks = IssueFilterSettingsPatch.Forks.all,
                hiddenLabels = emptyList(),
            ),
            IssueFilterRules.patch(before, reset),
        )
    }

    private val linked = repo("a").copy(path = "/link/a", realPath = "/real/a")

    @Test
    fun `an exception is found under either path of a repository`() {
        fun rule(vararg stored: Pair<String, String>) = IssueFilterRules.override(filter().copy(repoOverrides = mapOf(*stored)), linked)
        assertEquals("hide", rule("/real/a" to "hide"))
        assertEquals("hide", rule("/link/a" to "hide"))
        assertEquals("mine", rule("/link/a" to "hide", "/real/a" to "mine"))
        assertEquals("someday", rule("/real/a" to "someday"), "a rule this app doesn't know isn't the default")
        assertNull(rule("/real/b" to "hide"))
        assertNull(IssueFilterRules.override(filter(), linked))
    }

    @Test
    fun `an exception changes one repository and leaves the others`() {
        val others = mapOf("/gone" to "all", "/b" to "someday")
        val before = filter().copy(repoOverrides = others + ("/link/a" to "hide"))
        val mine = IssueFilterRules.overridden(before, linked, RepoOverride.Mine)
        assertEquals(others + ("/real/a" to "mine"), mine.repoOverrides)
        assertEquals(others, IssueFilterRules.overridden(before, linked, null).repoOverrides)
        assertEquals(others, IssueFilterRules.overridden(mine, linked, null).repoOverrides)
        assertEquals(mine.repoOverrides, IssueFilterRules.reset(mine).repoOverrides)
    }

    @Test
    fun `exceptions are sent when they changed, also when none is left`() {
        val one = filter().copy(repoOverrides = mapOf("/real/a" to "hide"))
        assertEquals(IssueFilterSettingsPatch(scope = IssueFilterSettingsPatch.Scope.mine), IssueFilterRules.patch(one, one.copy(scope = Scope.mine)))
        assertEquals(
            IssueFilterSettingsPatch(repoOverrides = emptyMap()),
            IssueFilterRules.patch(one, IssueFilterRules.overridden(one, linked, null)),
        )
    }

    private fun recap(state: RecapState = RecapState.ready) =
        Recap("a", state, "Shipped", "**Result**", listOf("Follow up"), 1, RecapVerdict.ready)

    @Test
    fun `the last one finished comes first`() {
        val rows = listOf(session("old").copy(archivedAt = 1), session("b").copy(archivedAt = 99), session("a").copy(archivedAt = 99))
        assertEquals(listOf("a", "b", "old"), DoneRules.sorted(rows).map { it.id })
    }

    @Test
    fun `the finished ones follow the repository and the origin`() {
        val night = session("night", repo = "/repos/b").copy(scheduleId = "sch-1", archivedAt = 1)
        val rows = listOf(night, session("mine").copy(archivedAt = 2), session("drained").copy(auto = true, archivedAt = 3))
        assertEquals(listOf("drained", "mine", "night"), DoneRules.finished(rows, emptySet(), null).map { it.id })
        assertEquals(listOf("night"), DoneRules.finished(rows, emptySet(), SessionOrigin.Scheduled).map { it.id })
        assertEquals(emptyList(), DoneRules.finished(rows, setOf("/repos/a"), SessionOrigin.Scheduled))
    }

    @Test
    fun `only a ready recap has a verdict and speaks for its session`() {
        val row = session("a")
        for (state in listOf(RecapState.generating, RecapState.failed)) assertNull(DoneRules.verdict(recap(state)))
        assertEquals(RecapVerdict.ready, DoneRules.verdict(recap()))
        assertEquals("Shipped", DoneRules.snippet(row, recap()))
        assertEquals(row.name, DoneRules.snippet(row, recap(RecapState.failed)))
        assertEquals(row.prompt, DoneRules.snippet(row.copy(name = ""), null))
    }

    @Test
    fun `how long ago is rounded down, and never in the future`() {
        assertEquals(
            listOf("0s", "59s", "1m", "59m", "1h", "23h", "3d"),
            listOf(-5_000L, 59_999, 60_000, 3_599_999, 3_600_000, 86_399_999, 3 * 86_400_000L).map(DoneRules::ago),
        )
    }

    @Test
    fun `a missing recap says why`() {
        fun at(time: Long) = session("a").copy(archivedAt = time)
        assertEquals(R.string.recap_predates_feature, DoneRules.missing(at(1_781_423_072_999), null))
        assertEquals(R.string.recap_unavailable, DoneRules.missing(at(1_781_423_073_000), null))
        assertEquals(R.string.recap_empty_legacy, DoneRules.missing(at(1), recap(RecapState.empty)))
        assertNull(DoneRules.missing(at(1), recap(RecapState.failed)), "the recap says it itself")
    }

    @Test
    fun `bringing back needs a second tap within its time`() {
        val taps = SecondTap(3_000)
        assertFalse(taps.tap(1_000))
        assertFalse(taps.tap(4_000), "too late, so it is a first one again")
        assertTrue(taps.tap(6_999))
        assertFalse(taps.tap(7_000), "the next one starts over")
    }

    @Test
    fun `every code of a refused return has its text`() {
        assertEquals(
            listOf(
                R.string.restore_in_progress,
                R.string.restore_not_archived,
                R.string.restore_cannot,
                R.string.restore_branch_gone,
                R.string.restore_branch_in_use,
                R.string.restore_failed,
                R.string.restore_failed,
            ),
            listOf("in_progress", "not_archived", "cannot_restore", "branch_gone", "branch_in_use", "future", null)
                .map(DoneRules::restoreFailure),
        )
    }

    @Test
    fun `an unknown reason for holding a task is called that`() {
        assertEquals(R.string.native_held_reason_usage, HeldRules.reason(HeldReason.usage))
        assertEquals(R.string.native_held_reason_unknown, HeldRules.reason(HeldReason.unknown_default_open_api))
        assertEquals(R.string.native_held_reason_unknown, HeldRules.reason(null))
    }

    // Changing a held task.

    /** Everything a task can have, as the server sends it. */
    private val everything =
        ShepherdJson.decodeFromString<HeldQueueInput>(
            """{"repoPath":"/a","baseBranch":"feature/base","prompt":"Fix the queue","queue":true,"afterSession":"s0","afterSessionId":"s0",
                "heldClaim":{"repoPath":"/a","number":7},"baseCommit":"abc","agentProvider":"codex","model":"gpt-test","effort":"high",
                "executionEffort":"low","images":["/tmp/1.png"],"planGateEnabled":true,"autopilotEnabled":false,"sandboxProfile":"standard",
                "plain":false,"force":true,"mergeTrainPrs":[12,34],"issueRef":{"number":7,"url":"u","title":"t","body":"b"},
                "research":false,"epicAuthoring":false,"bootstrap":false,"attachmentNames":["shot.png"],
                "launchUiState":{"researchChecked":false,"planGateChecked":true,"autopilotChecked":false},
                "requirements":["browser"],"auto":true}"""
        )

    private fun fields(input: Any): Map<String, JsonElement> =
        when (input) {
            is HeldQueueInput -> ShepherdJson.encodeToJsonElement(input).jsonObject
            is CreateSessionRequest -> ShepherdJson.encodeToJsonElement(input).jsonObject
            else -> error("")
        }

    @Test
    fun `an edit sends back everything it doesn't show`() {
        val kept = fields(everything) - setOf("auto", "heldClaim", "afterSession", "afterSessionId", "queue")
        val draft = HeldRules.draft(everything)
        assertEquals(kept, fields(HeldRules.editRequest(everything, draft)))
        val edited = HeldRules.editRequest(everything, draft.copy(prompt = "Edited", branch = "main", effort = "default"))
        assertEquals(kept - "effort" + mapOf("prompt" to JsonPrimitive("Edited"), "baseBranch" to JsonPrimitive("main")), fields(edited))
        // What the server keeps by itself is all that is missing here, so a new field of the contract is noticed.
        val shared = HeldQueueInput.serializer().descriptor.elementNames.toSet() intersect CreateSessionRequest.serializer().descriptor.elementNames.toSet()
        assertEquals(setOf("afterSession", "queue", "placement", "continuation"), shared - fields(edited).keys - "effort")
        val from = SessionContinuationFrom("studio", "TASK-1", AgentProvider.codex)
        val continued =
            HeldQueueInput("/a", "main", "x", continuation = SessionContinuation("work", "abc", SessionContinuation.HandoffMode.summarize, from, listOf("more")))
        assertEquals(continued.continuation, HeldRules.editRequest(continued, HeldRules.draft(continued)).continuation)
    }

    @Test
    fun `an edit needs a repository, a branch and a prompt of any length`() {
        val draft = HeldRules.draft(everything)
        assertTrue(HeldRules.canSave(draft.copy(prompt = "a".repeat(8_001))))
        for (bad in listOf(draft.copy(prompt = " \n "), draft.copy(repo = " "), draft.copy(branch = " "))) assertFalse(HeldRules.canSave(bad))
    }

    @Test
    fun `another repository drops the linked issue, back in its own it is linked again`() {
        val moved = HeldRules.draft(everything).copy(repo = "/b")
        assertEquals(7L, HeldRules.droppedIssue(everything, moved)?.number)
        assertNull(HeldRules.editRequest(everything, moved).issueRef)
        assertNull(HeldRules.droppedIssue(everything, moved.copy(repo = "/a")))
        assertNull(HeldRules.droppedIssue(everything.copy(issueRef = null), moved))
    }

    @Test
    fun `some tasks can't change their repository`() {
        val free = HeldQueueInput("/a", "main", "x", mergeTrainPrs = emptyList(), bootstrap = false)
        assertFalse(HeldRules.repoFixed(free))
        for (fixed in listOf(free.copy(baseCommit = "abc"), free.copy(mergeTrainPrs = listOf(1)), free.copy(bootstrap = true)))
            assertTrue(HeldRules.repoFixed(fixed))
    }

    @Test
    fun `another CLI keeps only what it has too`() {
        val draft = HeldRules.draft(everything)
        assertEquals(draft, draft.on(AgentProvider.codex, false), "a model this app doesn't know stays with its CLI")
        assertEquals("default" to "high", draft.on(AgentProvider.claude, false).let { it.model to it.effort })
        assertEquals("default", draft.copy(effort = "ultra").on(AgentProvider.claude, false).effort)
        assertEquals("default", draft.copy(effort = "ultra").with(model = "gpt-5.5").effort)
    }

    @Test
    fun `where the session of owed steps is`() {
        val record = PostMergeSteps("s1", "TASK-1", "/a", 1, "x", emptyList(), null, null, 1, 1, null, sessionExists = true)
        assertEquals(OwedSession.Live, OwedRules.session(record, setOf("s1")))
        assertEquals(OwedSession.Archived, OwedRules.session(record, setOf("s2")))
        assertEquals(OwedSession.Gone, OwedRules.session(record.copy(sessionExists = false), emptySet()))
        assertEquals(OwedSession.Gone, OwedRules.session(record.copy(sessionExists = null), emptySet()), "an older server doesn't say")
    }
}
