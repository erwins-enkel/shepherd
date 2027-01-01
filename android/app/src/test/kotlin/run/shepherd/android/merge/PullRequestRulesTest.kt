package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.actions.PrRead
import run.shepherd.android.actions.openPr
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.PrReviewerOptions
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.WorkflowJob
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words

fun reviewers(
    vararg logins: String,
    unavailable: Boolean = false,
    requested: List<String> = emptyList(),
    author: String? = "ada",
    default: String? = null,
    number: Long = 42,
) =
    PrReviewerOptions(
        logins = logins.toList(),
        unavailable = unavailable,
        prNumber = number,
        repoSlug = null,
        isFork = false,
        requestedReviewers = requested,
        authorLogin = author,
        defaultReviewer = default,
        isDraft = false,
    )

/** The cases of `GitPanelCoreTests.swift`, and what the tab shows and offers. */
class PullRequestRulesTest {
    private val rules = PullRequestRules
    private val session = session().copy(branch = "work")
    private val none = git(PrState.none).copy(kind = ForgeKind.github)

    private fun offered(page: PrPage) = rules.offered(session, page)

    @Test
    fun `without a branch there is no pull request and nothing to do`() {
        for (branch in listOf(null, "")) for (terminal in listOf(false, true)) for (known in listOf(none, openPr())) {
            val without = session.copy(branch = branch, terminal = terminal)
            val page = rules.page(without, known, PrRead.Read(known))
            assertEquals(PrPage(), page)
            assertTrue(page.none)
            assertEquals(emptyList(), rules.offered(without, PrPage(known)))
        }
    }

    @Test
    fun `the list goes before the tab's own read`() {
        assertEquals(PrPage(openPr(1)), rules.page(session, openPr(1), PrRead.Read(openPr(2))))
        assertEquals(PrPage(none), rules.page(session, null, PrRead.Read(none)))
        assertEquals(PrPage(loading = true), rules.page(session, null, null))
        assertEquals(PrPage(openPr(1)), rules.page(session, openPr(1), null))
    }

    @Test
    fun `only an answer says that there is no pull request`() {
        assertTrue(rules.page(session, null, PrRead.Read(null)).none, "no forge")
        assertTrue(rules.page(session, none, null).none)
        assertFalse(rules.page(session, null, null).none)
        assertFalse(rules.page(session, null, PrRead.Failed).none)
        assertFalse(rules.page(session, none, PrRead.Failed).none)
        assertEquals(PrPage(openPr(1), failed = true), rules.page(session, openPr(1), PrRead.Failed))
    }

    @Test
    fun `each state offers its own steps`() {
        assertEquals(listOf(PrStep.Create), offered(PrPage(none)))
        assertEquals(emptyList(), offered(PrPage(none, failed = true)), "there may be one by now")
        assertEquals(emptyList(), offered(PrPage()), "no forge")
        assertEquals(listOf(PrStep.RequestReview, PrStep.Draft, PrStep.Close), offered(PrPage(openPr())))
        assertEquals(listOf(PrStep.RequestReview, PrStep.Ready, PrStep.Close), offered(PrPage(openPr().copy(isDraft = true))))
        assertEquals(listOf(PrStep.Draft, PrStep.Close), offered(PrPage(openPr().copy(kind = ForgeKind.gitea))))
        for (kind in listOf(ForgeKind.local, ForgeKind.unknown_default_open_api, null))
            assertEquals(emptyList(), offered(PrPage(openPr().copy(kind = kind))))
        for (state in listOf(PrState.merged, PrState.closed, PrState.unknown_default_open_api))
            assertEquals(emptyList(), offered(PrPage(openPr().copy(state = state))))
    }

    @Test
    fun `only an open GitHub pull request with a number can get a reviewer`() {
        assertTrue(rules.canRequestReview(openPr()))
        assertFalse(rules.canRequestReview(openPr().copy(kind = ForgeKind.local)))
        assertFalse(rules.canRequestReview(openPr().copy(number = null)))
        assertFalse(rules.canRequestReview(openPr().copy(state = PrState.closed)))
    }

    @Test
    fun `neither the author nor who was asked is offered`() {
        assertEquals(listOf("grace", "lin"), rules.candidates(reviewers("ada", "grace", "lin")))
        assertEquals(listOf("lin"), rules.candidates(reviewers("ada", "grace", "lin", requested = listOf("grace"))))
        assertEquals(listOf("lin"), rules.candidates(reviewers("Ada", "Grace", "lin", requested = listOf("grace"))))
        assertEquals(emptyList(), rules.candidates(reviewers("ada", "grace", unavailable = true)))
    }

    @Test
    fun `the repository's reviewer is picked if they can be asked`() {
        assertEquals("lin", rules.preselected(reviewers("ada", "grace", "lin", default = "lin")))
        assertEquals("grace", rules.preselected(reviewers("ada", "grace", "lin", default = "ada")))
        assertEquals("grace", rules.preselected(reviewers("ada", "grace", "lin")))
        assertNull(rules.preselected(reviewers("ada")))
    }

    @Test
    fun `a draft, a missing choice and a busy tab lock the request`() {
        assertFalse(rules.reviewBlocked(openPr(), "grace", busy = false))
        assertFalse(rules.reviewBlocked(openPr().copy(isDraft = null), "grace", busy = false))
        assertTrue(rules.reviewBlocked(openPr().copy(isDraft = true), "grace", busy = false))
        assertTrue(rules.reviewBlocked(openPr(), null, busy = false))
        assertTrue(rules.reviewBlocked(openPr(), "grace", busy = true))
    }

    @Test
    fun `what CI says`() {
        assertEquals(words(R.string.gitrail_ci_passing), rules.checks(ChecksState.success))
        assertEquals(words(R.string.gitrail_ci_pending), rules.checks(ChecksState.pending))
        assertEquals(words(R.string.gitrail_ci_failing), rules.checks(ChecksState.failure))
        assertEquals(words(R.string.gitrail_ci_none), rules.checks(ChecksState.none))
        assertEquals(words(R.string.android_unknown), rules.checks(ChecksState.unknown_default_open_api))
        assertEquals(words(R.string.android_pr_check_no_result), rules.job(ChecksState.none), "a skipped check is still a check")
        assertEquals(words(R.string.gitrail_ci_failing), rules.job(ChecksState.failure))
    }

    @Test
    fun `failed checks come first, then by name`() {
        val jobs =
            listOf(
                WorkflowJob("z", ChecksState.success),
                WorkflowJob("skipped", ChecksState.none),
                WorkflowJob("a", ChecksState.success),
                WorkflowJob("new", ChecksState.unknown_default_open_api),
                WorkflowJob("slow", ChecksState.pending),
                WorkflowJob("red", ChecksState.failure),
            )
        assertEquals(listOf("red", "slow", "new", "a", "z", "skipped"), rules.jobs(openPr().copy(jobs = jobs)).map { it.name })
        assertEquals(emptyList(), rules.jobs(openPr()))
    }
}
