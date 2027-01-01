package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueFilterSettings
import run.shepherd.android.api.models.IssueFilterSettings.Forks
import run.shepherd.android.api.models.IssueFilterSettings.Scope
import run.shepherd.android.task.IssueFilter.About
import run.shepherd.android.task.IssueFilter.Stage
import run.shepherd.android.task.IssueFilter.View

/** `IssueFilterParityTests.swift` and the filter cases of `IssuePickerTests.swift`. */
class IssueFilterTest {
    private fun issue(vararg assignees: String, author: String? = null, labels: List<String> = emptyList(), number: Long = 412) =
        Issue(number, "Title", "", "https://x/$number", labels, createdAt = 0, assignees = assignees.toList(), author = author)

    private fun filter(
        scope: Scope = Scope.all,
        forks: Forks = Forks.all,
        hidden: List<String> = emptyList(),
        active: Boolean = false,
        subIssues: Boolean = false,
        blocked: Boolean = false,
    ) = IssueFilterSettings(scope, forks, hidden, active, subIssues, blocked)

    private val me = About(viewer = "me")
    private val assigned = issue("me", "x")
    private val authored = issue("x", author = "me")
    private val unassigned = issue()
    private val others = issue("x", author = "y")

    private fun stage(issue: Issue, filter: IssueFilterSettings?, about: About = me, view: View = View()) =
        IssueFilter.apply(listOf(issue), filter, about, view).emptiedBy

    @Test
    fun `scope and forks hide what the server hides`() {
        fun check(scope: Scope, forks: Forks, fork: Boolean, vararg expected: Stage?) =
            assertEquals(
                expected.toList(),
                listOf(assigned, authored, unassigned, others).map { stage(it, filter(scope, forks), me.copy(fork = fork)) },
                "$scope $forks $fork",
            )
        check(Scope.all, Forks.all, false, null, null, null, null)
        check(Scope.mine_unassigned, Forks.all, false, null, null, null, Stage.Scope)
        check(Scope.mine, Forks.all, false, null, null, Stage.Scope, Stage.Scope)
        check(Scope.all, Forks.own, false, null, null, null, null)
        check(Scope.all, Forks.own, true, null, null, Stage.Forks, Stage.Forks)
        check(Scope.all, Forks.hide, true, Stage.Forks, Stage.Forks, Stage.Forks, Stage.Forks)
        check(Scope.all, Forks.hide, false, null, null, null, null)
        check(Scope.mine_unassigned, Forks.own, true, null, null, Stage.Forks, Stage.Scope)
        check(Scope.mine, Forks.hide, true, Stage.Forks, Stage.Forks, Stage.Scope, Stage.Scope)
        check(Scope.unknown_default_open_api, Forks.unknown_default_open_api, true, null, null, null, null)
    }

    @Test
    fun `what isn't known hides nothing`() {
        for (scope in Scope.entries) assertNull(stage(others, filter(scope, Forks.own), About(fork = true)), "$scope")
        assertEquals(Stage.Forks, stage(others, filter(forks = Forks.hide), About(fork = true)))
        assertNull(stage(issue("x", labels = listOf("shepherd:active", "blocked")), filter = null, me.copy(subIssues = setOf(412))))
        assertNull(stage(others, filter(), me.copy(exception = "from the future")))
    }

    @Test
    fun `an exception for the repo replaces scope and forks`() {
        fun excepted(exception: String, issue: Issue, filter: IssueFilterSettings = filter(Scope.all, Forks.hide), viewer: String? = "me") =
            stage(issue, filter, About(viewer, fork = true, exception = exception))
        for (issue in listOf(assigned, unassigned, others)) assertEquals(Stage.Repo, excepted("hide", issue))
        assertNull(excepted("all", others, filter(Scope.mine, Forks.own)))
        assertNull(excepted("mine", authored))
        assertEquals(Stage.Repo, excepted("mine", unassigned))
        assertNull(excepted("mine_unassigned", unassigned))
        assertEquals(Stage.Repo, excepted("mine_unassigned", others))
        assertNull(excepted("mine", others, viewer = null))
        assertEquals(Stage.HiddenLabels, excepted("all", issue(labels = listOf("WIP")), filter(hidden = listOf("wip"))))
    }

    @Test
    fun `every other rule names itself`() {
        fun labelled(label: String) = issue(labels = listOf(label))
        assertEquals(Stage.HiddenLabels, stage(labelled("bug"), filter(hidden = listOf("BUG"))))
        assertEquals(Stage.Active, stage(labelled("shepherd:active"), filter(active = true)))
        assertEquals(Stage.Blocked, stage(labelled("status/Blocked-upstream"), filter(blocked = true)))
        assertNull(stage(labelled("unblocked"), filter(blocked = true)))
        assertEquals(Stage.SubIssues, stage(issue(), filter(subIssues = true), me.copy(subIssues = setOf(412))))
        assertNull(stage(issue(), filter(subIssues = true), me.copy(subIssues = setOf(412), epics = setOf(412))))
        assertEquals(Stage.Author, stage(issue(), filter = null, view = View(author = "x")))
        assertEquals(Stage.Labels, stage(labelled("bug"), filter = null, view = View(labels = setOf("bug", "urgent"))))
        // The first one counts.
        assertEquals(Stage.Scope, stage(issue("x", labels = listOf("shepherd:active")), filter(Scope.mine, active = true)))
    }

    @Test
    fun `no issues at all is nobody's doing`() {
        assertEquals(IssueFilter.Result(emptyList()), IssueFilter.apply(emptyList(), filter(Scope.mine), me))
        assertEquals(listOf(assigned), IssueFilter.apply(listOf(others, assigned), filter(Scope.mine), me).issues)
    }

    @Test
    fun `labels another rule already hides aren't offered`() {
        val issues = listOf(issue(author = "zoe", labels = listOf("ui", "blocked", "shepherd:active")), issue(author = "Ann", labels = listOf("Api", "ui")))
        assertEquals(listOf("Api", "blocked", "ui"), IssueFilter.labels(issues, filter()))
        assertEquals(listOf("Api", "ui"), IssueFilter.labels(issues, filter(blocked = true)))
        assertEquals(listOf("Ann", "zoe"), IssueFilter.authors(issues))
    }

    @Test
    fun `only rules that can hide something count`() {
        val all = filter(Scope.mine, Forks.own, listOf("wip"), active = true, subIssues = true, blocked = true)
        assertEquals(9, IssueFilter.count(all, "me", View("x", setOf("bug", "urgent"))))
        assertEquals(5, IssueFilter.count(all, null, View()))
        assertEquals(0, IssueFilter.count(filter(), "me", View()))
        assertEquals(0, IssueFilter.count(null, "me", View()))
    }
}
