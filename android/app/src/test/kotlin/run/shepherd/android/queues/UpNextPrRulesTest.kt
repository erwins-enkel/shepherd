package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.PrKind
import run.shepherd.android.api.models.PrReview
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.UpNextCachedSnapshot
import run.shepherd.android.api.models.UpNextPrAction
import run.shepherd.android.api.models.UpNextPrBand
import run.shepherd.android.api.models.UpNextPrBlockReason
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Tint
import run.shepherd.android.herd.words

/** `UpNextPrsTests.swift`. */
class UpNextPrRulesTest {
    private val conflict = pr(1, UpNextPrBand.blocked, UpNextPrAction.fix, UpNextPrBlockReason.conflict)
    private val behind = pr(2, UpNextPrBand.blocked, UpNextPrAction.fix, UpNextPrBlockReason.behind, base = "develop")
    private val red = pr(3, UpNextPrBand.blocked, UpNextPrAction.fix, UpNextPrBlockReason.ci_failed, ChecksState.failure)
    private val running = pr(4, UpNextPrBand.review, null, checks = ChecksState.pending)
    private val approval =
        pr(
            7,
            UpNextPrBand.blocked,
            UpNextPrAction.approve_on_forge,
            UpNextPrBlockReason.workflow_approval,
            ChecksState.none,
            approval = true,
        )

    @Test
    fun `only an unknown group is left out`() {
        fun row(number: Int, rest: String) =
            """{"repoPath":"/r/web","repoSlug":null,"repoLabel":"web","number":$number,"title":"t","url":"u","author":"kai",
                "createdAt":1,"mergeable":null,$rest}"""
        val rows =
            listOf(
                row(911, """"kind":"regular","checks":"success","band":"ready","action":"merge""""),
                row(12, """"kind":"someday","checks":"weird","band":"blocked","action":"teleport","blockReason":"solar_flare""""),
                row(2, """"kind":"regular","checks":"none","action":null,"band":"someday""""),
            )
        val snapshot =
            ShepherdJson.decodeFromString<UpNextCachedSnapshot>(
                """{"generatedAt":1,"sections":[],"repoCount":1,"fallback":null,"failedRepoCount":0,"pullRequests":$rows}"""
            )
        val known = UpNextPrRules.known(snapshot)
        assertEquals(listOf(911L, 12L), known.map { it.number })
        val odd = known.last()
        assertEquals(listOf(ChecksState.none, null, null), listOf(odd.checks, odd.action, odd.blockReason))
        assertEquals(listOf(UpNextPrAction.review, UpNextPrAction.merge), UpNextPrRules.actions(odd))
        // An older server sends none at all.
        assertTrue(UpNextPrRules.known(snapshot()).isEmpty())
        assertTrue(UpNextPrRules.known(null).isEmpty())
    }

    @Test
    fun `the groups keep their order and are sorted within`() {
        val prs =
            listOf(
                pr(5, UpNextPrBand.blocked, UpNextPrAction.fix, age = 50),
                pr(1, title = "b", age = 10),
                pr(2, title = "a", age = 20),
                pr(3, UpNextPrBand.dependabot, kind = PrKind.dependabot, repo = "/r/api"),
                pr(4, UpNextPrBand.review, UpNextPrAction.review, age = 30),
            )
        fun first(sort: UpNextSort) = UpNextPrRules.groups(prs, sort).first().prs.map { it.number }
        assertEquals(
            listOf(UpNextPrBand.ready, UpNextPrBand.review, UpNextPrBand.blocked, UpNextPrBand.dependabot),
            UpNextPrRules.groups(prs, UpNextSort.Newest).map { it.band },
        )
        assertEquals(listOf(2L, 1L), first(UpNextSort.Newest))
        assertEquals(listOf(1L, 2L), first(UpNextSort.Oldest))
        assertEquals(listOf(2L, 1L), first(UpNextSort.TitleAscending))
        assertEquals(listOf(1L, 2L), first(UpNextSort.Recommended), "the server's order")
        assertEquals(listOf(UpNextPrBand.dependabot), UpNextPrRules.groups(prs, UpNextSort.Newest, setOf("/r/api")).map { it.band })
    }

    @Test
    fun `the status names the block, then the checks`() {
        val green = words(R.string.native_ios_upnext_pr_ci_green)
        val status = UpNextPrRules.status(conflict)
        assertEquals(listOf(words(R.string.native_ios_upnext_pr_status_conflict), green), status.map { it.text })
        assertEquals(listOf(Tint.Red to false, Tint.Green to true), status.map { it.tint to it.dot })
        assertEquals(listOf(words(R.string.native_ios_upnext_pr_ci_red)), UpNextPrRules.status(red).map { it.text })
        assertEquals(
            listOf(words(R.string.native_ios_upnext_pr_status_approval), words(R.string.native_ios_upnext_pr_ci_none)),
            UpNextPrRules.status(approval).map { it.text },
        )
        assertEquals(listOf(Tint.Amber), UpNextPrRules.status(running).map { it.tint })
        assertEquals(words(R.string.native_ios_upnext_pr_status_approval), UpNextPrRules.status(pr(5, approval = true)).first().text)
    }

    @Test
    fun `facts are the server's`() {
        val ready = pr(1).copy(latestReview = PrReview(PrReviewState.changes_requested, "pat", 7), closesIssue = 972)
        assertEquals(words(R.string.native_ios_upnext_pr_mergeable_yes), UpNextPrRules.mergeability(ready).text)
        assertEquals(words(R.string.native_ios_upnext_pr_review_changes, "@pat"), UpNextPrRules.review(ready))
        assertEquals("main · Squash", UpNextPrRules.target(ready))
        assertEquals("https://github.test/o/web/issues/972", UpNextPrRules.closesUrl(ready))
        val bare = pr(2, base = null).copy(mergeMethod = null, mergeable = null)
        assertEquals(words(R.string.mergeconfirm_value_unknown), UpNextPrRules.mergeability(bare).text)
        assertEquals(words(R.string.native_ios_upnext_pr_review_none), UpNextPrRules.review(bare))
        assertNull(UpNextPrRules.target(bare))
        assertNull(UpNextPrRules.closesUrl(bare))
        assertEquals(words(R.string.native_ios_upnext_pr_status_behind), UpNextPrRules.mergeability(behind).text)
    }

    @Test
    fun `the recommended action comes first, a fix only where the server offers it`() {
        val (fix, review, merge, rebase, approve) =
            listOf(
                UpNextPrAction.fix,
                UpNextPrAction.review,
                UpNextPrAction.merge,
                UpNextPrAction.dependabot_rebase,
                UpNextPrAction.approve_on_forge,
            )
        assertEquals(listOf(fix, review, merge), UpNextPrRules.actions(conflict))
        assertEquals(listOf(review, merge), UpNextPrRules.actions(pr(5, UpNextPrBand.review, review)))
        assertEquals(listOf(merge, review), UpNextPrRules.actions(pr(6)))
        assertEquals(listOf(approve, review, merge), UpNextPrRules.actions(approval))
        val bot = pr(8, UpNextPrBand.dependabot, rebase, UpNextPrBlockReason.behind, kind = PrKind.dependabot)
        assertEquals(listOf(rebase, review, merge), UpNextPrRules.actions(bot))
        assertEquals(listOf(review, merge), UpNextPrRules.actions(pr(9, action = rebase)), "not one of Dependabot's")
    }

    @Test
    fun `a merge says why it has to wait`() {
        assertEquals(words(R.string.native_ios_upnext_pr_lock_conflict, "main"), UpNextPrRules.mergeLock(conflict))
        assertEquals(words(R.string.native_ios_upnext_pr_lock_behind, "develop"), UpNextPrRules.mergeLock(behind))
        assertEquals(words(R.string.native_ios_upnext_pr_lock_ci), UpNextPrRules.mergeLock(red))
        assertEquals(words(R.string.native_ios_upnext_pr_lock_running), UpNextPrRules.mergeLock(running))
        assertEquals(words(R.string.native_ios_upnext_pr_lock_approval), UpNextPrRules.mergeLock(approval))
        assertNull(UpNextPrRules.mergeLock(pr(5, UpNextPrBand.review, UpNextPrAction.review)))
    }
}
