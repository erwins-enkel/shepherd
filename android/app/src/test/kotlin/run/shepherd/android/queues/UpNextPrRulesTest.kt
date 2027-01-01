package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.DependabotCommandBody.Command
import run.shepherd.android.api.models.MergeMethod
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
        // The cases of `up-next-prs.test.ts`.
        assertEquals(words(R.string.upnext_pr_why_review), UpNextPrRules.mergeLock(pr(5, UpNextPrBand.review, UpNextPrAction.review)))
        val computing = pr(6, action = null).copy(mergeable = null)
        assertEquals(words(R.string.upnext_pr_why_mergeability), UpNextPrRules.mergeLock(computing))
        assertEquals(
            words(R.string.native_ios_upnext_pr_lock_running),
            UpNextPrRules.mergeLock(computing.copy(checks = ChecksState.pending)),
        )
    }

    @Test
    fun `only a merge the server recommends is free`() {
        assertNull(UpNextPrRules.mergeLock(pr(1)))
        assertNull(UpNextPrRules.mergeLock(pr(1, checks = ChecksState.none)), "a repository without CI")
        for (action in UpNextPrAction.entries - UpNextPrAction.merge + null)
            assertNotNull(UpNextPrRules.mergeLock(UpNextPrRules.readable(pr(1, action = action))), "$action")
        for (reason in UpNextPrBlockReason.entries - UpNextPrBlockReason.unknown_default_open_api)
            assertNotNull(UpNextPrRules.mergeLock(pr(1, block = reason)), "$reason")
        for (checks in listOf(ChecksState.failure, ChecksState.pending)) assertNotNull(UpNextPrRules.mergeLock(pr(1, checks = checks)))
    }

    @Test
    fun `there is a choice of methods only where the repository allows another one`() {
        val squash = pr(1)
        fun methods(vararg allowed: MergeMethod) = UpNextPrRules.methods(squash.copy(allowedMergeMethods = allowed.toList()))
        assertEquals(emptyList(), UpNextPrRules.methods(squash.copy(allowedMergeMethods = null)))
        assertEquals(emptyList(), methods())
        assertEquals(emptyList(), methods(MergeMethod.squash))
        assertEquals(emptyList(), methods(MergeMethod.squash, MergeMethod.unknown_default_open_api))
        assertEquals(listOf(MergeMethod.squash, MergeMethod.rebase), methods(MergeMethod.squash, MergeMethod.rebase))
        assertEquals(listOf(MergeMethod.merge), methods(MergeMethod.merge))
        assertEquals(MergeMethod.squash, UpNextPrRules.replacedMethod(squash, MergeMethod.rebase))
        assertNull(UpNextPrRules.replacedMethod(squash, MergeMethod.squash))
        assertNull(UpNextPrRules.replacedMethod(squash, null))
        assertNull(UpNextPrRules.replacedMethod(squash.copy(mergeMethod = null), MergeMethod.rebase))
    }

    @Test
    fun `only those that can be merged right now count as ready`() {
        val prs = listOf(pr(1), pr(2, action = null), conflict, pr(3, UpNextPrBand.dependabot, kind = PrKind.dependabot), pr(4))
        assertEquals(2, UpNextPrRules.readyCount(prs))
        assertEquals(0, UpNextPrRules.readyCount(emptyList()))
    }

    @Test
    fun `a review starts at the target and doesn't plan`() {
        val request = UpNextPrRules.reviewRequest(pr(985, base = "develop"), "develop", "review it")
        assertEquals(CreateSessionRequest("/r/web", "develop", "review it", planGateEnabled = false), request)
    }

    @Test
    fun `a train takes the unblocked green ones of the repository with the most`() {
        fun bot(
            number: Long,
            repo: String = "/r/web",
            action: UpNextPrAction? = UpNextPrAction.merge,
            block: UpNextPrBlockReason? = null,
            checks: ChecksState = ChecksState.success,
            title: String = "bump $number",
        ) = pr(number, UpNextPrBand.dependabot, action, block, checks, PrKind.dependabot, repo, title)
        val prs =
            listOf(
                bot(1, repo = "/r/api"),
                bot(2),
                bot(3),
                bot(4, action = UpNextPrAction.dependabot_rebase, block = UpNextPrBlockReason.behind),
                bot(5, action = null, checks = ChecksState.pending),
                pr(6),
            )
        val plan = assertNotNull(UpNextPrRules.trainPlan(prs))
        assertEquals(TrainPlan("/r/web", "web", listOf(prs[1], prs[2]), otherRepoCount = 1), plan)
        assertEquals(
            "- #2 bump 2 — https://github.test/o/web/pull/2\n- #3 bump 3 — https://github.test/o/web/pull/3",
            UpNextPrRules.trainLines(plan),
        )
        assertEquals(
            CreateSessionRequest(
                "/r/web",
                "main",
                "land them",
                planGateEnabled = false,
                autopilotEnabled = false,
                mergeTrainPrs = listOf(2, 3),
            ),
            UpNextPrRules.trainRequest(plan, "main", "land them"),
        )
        assertNull(UpNextPrRules.trainPlan(prs.drop(3)))
    }

    /** The cases of `up-next-prs.test.ts`. */
    @Test
    fun `an ignore is about the one update, or names a dependency of the group`() {
        val grouped = "Bumps the python group with 2 updates: x.\n\n"
        for ((body, targets) in
            listOf(
                "Bumps [rustls](https://x.test) from 0.23.45 to 0.23.46.\n" to listOf(null),
                // A release note may quote another one.
                "Bumps [a](https://x.test) from 1 to 2.\nBumps the build group\n" to listOf(null),
                "Bumps the production-dependencies group with 1 update in the /ui directory: @pierre/diffs.\n\n" +
                    "Updates `@pierre/diffs` from 1.6.1 to 1.6.2\n" to listOf("@pierre/diffs"),
                "Bumps the cargo-minor-patch group in /cli with 1 update: [libc](https://x.test).\n\n" +
                    "Updates `libc` from 0.2.189 to 0.2.191\n" to listOf("libc"),
                "Bumps the development-dependencies group with 1 update in the /extension directory: x.\n" +
                    "Bumps the development-dependencies group with 1 update in the /ui directory: y.\n\n" +
                    "Updates `@types/chrome` from 0.3.6 to 0.3.7\n<details></details>\n" +
                    "Updates `magic-string` from 1.4.4 to 1.4.5\n" +
                    "Updates `magic-string` from 1.4.3 to 1.4.5\n" to listOf("@types/chrome", "magic-string"),
                grouped + "Updates `uvicorn[standard]` from 0.30 to 0.31\nUpdates `pkg[a,b]` from 1 to 2\n" to
                    listOf("uvicorn[standard]", "pkg[a,b]"),
                grouped + "Updates `not a name` from 1 to 2\nUpdates `libc` from 1 to 2\n" to listOf("libc"),
                "Bumps the actions group with 2 updates.\n" to emptyList(),
            )) assertEquals(targets, UpNextPrRules.ignoreTargets(body), body)
    }

    @Test
    fun `a command says what it does before it is sent`() {
        val bot = pr(4, UpNextPrBand.dependabot, kind = PrKind.dependabot)
        val major = words(R.string.depcmd_level_major)
        assertEquals(words(R.string.depcmd_confirm_recreate_title, 4), UpNextPrRules.confirmTitle(bot, Command.recreate, null))
        assertEquals(words(R.string.depcmd_confirm_recreate_body), UpNextPrRules.confirmBody(bot, Command.recreate, null))
        assertEquals(
            words(R.string.depcmd_confirm_ignore_body_this, 4, major),
            UpNextPrRules.confirmBody(bot, Command.ignore_major, null),
        )
        assertEquals(
            words(R.string.depcmd_confirm_ignore_body_dep, 4, major, "libc"),
            UpNextPrRules.confirmBody(bot, Command.ignore_major, "libc"),
        )
    }
}
