package run.shepherd.android.grants

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.GhGrant
import run.shepherd.android.api.models.GhPermissionRequest
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.PlanQuotaStatus
import run.shepherd.android.api.models.Repo
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SharedRepoGrant
import run.shepherd.android.api.models.SharedRepoRequest
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** The cases of `IOSGhGrantTests.swift` that the session list doesn't already cover, and those of `gh-grant.test.ts`. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionGrantsTest {
    private class Fake : GrantServer {
        val calls = mutableListOf<String>()
        var hold: CompletableDeferred<Unit>? = null
        var plain: Written<Unit> = Written.Done(Unit)
        var quota: Written<PlanQuotaStatus> = Written.Done(PlanQuotaStatus.started)

        private suspend fun <T> write(call: String, result: () -> T): T {
            calls += call
            hold?.await()
            return result()
        }

        override suspend fun answerGhRequest(id: String, granted: Boolean) = write("gh $granted") { plain }

        override suspend fun answerRepoRequest(id: String, request: SharedRepoRequest, answer: RepoAnswer) =
            write("repo ${request.id} $answer") { plain }

        override suspend fun revokeGhGrant(id: String, permission: String) = write("revoke $permission") { plain }

        override suspend fun revokeRepoGrant(id: String, repo: String, access: RepoAccess) = write("revoke $repo $access") { plain }

        override suspend fun resolveQuota(id: String, resume: Boolean) = write("quota $resume") { quota }
    }

    private fun ask(id: String = "r1") = GhPermissionRequest(id, GhPermissionRequest.Permission.workflows, "CI", emptyList(), 1)

    private fun askRepo(id: String = "q1", access: RepoAccess? = null) = SharedRepoRequest(id, "acme/api", "docs", 1, access)

    private val stalled = BlockReason(BlockReason.Shape.quota, emptyList(), listOf("fix it"), quotaKind = BlockReason.QuotaKind.rework)

    private fun situation(gh: GhPermissionRequest? = null, repo: SharedRepoRequest? = null, hold: BlockReason? = null) =
        GrantSituation(session(), gh, repo, hold, writable = true)

    private inner class Bench(scope: TestScope, var now: GrantSituation?) {
        val server = Fake()
        var refreshes = 0
        var repos: () -> List<Repo> = { listOf(Repo("a", "/repos/a", "a", "/repos/a", false, false, remoteSlug = "acme/shop")) }
        val grants = SessionGrants("s1", server, { repos() }, { now }, { refreshes++ }, scope)
        val notice
            get() = grants.notice(now!!)
    }

    private fun failed(text: Words) = Feedback(text, Feedback.Tone.Failed)

    @Test
    fun `nothing is granted before the repository is named`() = runTest {
        val bench = Bench(this, situation(ask()))
        assertFalse(bench.grants.canGrant(bench.now!!, ask()))
        bench.grants.answer(ask(), granted = true)
        assertEquals(emptyList(), bench.server.calls)
        bench.grants.nameRepo(bench.now!!.session)
        assertEquals(GrantRepo.Named("acme/shop"), bench.grants.repo)
        bench.grants.answer(ask(), granted = true)
        runCurrent()
        assertEquals(listOf("gh true"), bench.server.calls)
        assertNull(bench.grants.permission(bench.now!!), "it goes before the list says so")
    }

    @Test
    fun `a repository the server doesn't name is its checkout, never a guess`() = runTest {
        val bench = Bench(this, situation(ask()))
        for (repos in listOf<() -> List<Repo>>({ emptyList() }, { throw ServerProblemException(ServerProblem.Unreachable) })) {
            bench.repos = repos
            bench.grants.nameRepo(session())
            assertEquals(GrantRepo.Checkout("/repos/a"), bench.grants.repo)
        }
        val host = SessionHost("m", "Mac", InstancePlatform.macos)
        bench.grants.nameRepo(session().copy(host = host, remoteSlug = "acme/far"))
        assertEquals(GrantRepo.Named("acme/far"), bench.grants.repo)
    }

    @Test
    fun `a refusal keeps the request with the server's text, and its replacement doesn't inherit it`() = runTest {
        val bench = Bench(this, situation(ask()))
        bench.server.plain = Written.Refused("installation-lacks-permission", "Enable workflows.")
        bench.grants.answer(ask(), granted = false)
        runCurrent()
        assertEquals(ask(), bench.grants.permission(bench.now!!))
        assertEquals(failed(Words.Plain("Enable workflows.")), bench.notice)
        assertNull(bench.grants.busy)
        bench.now = situation(ask("r2"))
        assertNull(bench.notice)
    }

    @Test
    fun `a replaced request needs a tap of its own`() = runTest {
        val bench = Bench(this, situation(ask("r2"), askRepo("q2")))
        bench.grants.nameRepo(session())
        bench.grants.answer(ask("r1"), granted = true)
        bench.grants.answer(askRepo("q1"), RepoAnswer.Session)
        assertEquals(emptyList(), bench.server.calls)
    }

    @Test
    fun `nothing is sent while the list isn't current`() = runTest {
        val bench = Bench(this, situation(ask(), askRepo(), stalled).copy(writable = false))
        bench.grants.nameRepo(session())
        bench.grants.answer(ask(), granted = false)
        bench.grants.answer(askRepo(), RepoAnswer.Deny)
        bench.grants.resolve(stalled, resume = true)
        bench.grants.revoke(GhGrant(GhGrant.Permission.workflows, 1, "operator"))
        assertEquals(emptyList(), bench.server.calls)
    }

    @Test
    fun `one action at a time, and its answer leaves a new request alone`() = runTest {
        val bench = Bench(this, situation(ask()))
        bench.grants.nameRepo(session())
        bench.server.hold = CompletableDeferred()
        bench.grants.answer(ask(), granted = true)
        runCurrent()
        assertEquals(SessionGrants.Action.Grant, bench.grants.busy)
        bench.grants.answer(ask(), granted = false)
        bench.grants.revoke(GhGrant(GhGrant.Permission.workflows, 1, "operator"))
        bench.now = situation(ask("r2"))
        bench.server.hold?.complete(Unit)
        runCurrent()
        assertEquals(listOf("gh true"), bench.server.calls)
        assertEquals("r2", bench.grants.permission(bench.now!!)?.id)
    }

    @Test
    fun `a lost answer is neither done nor failed`() = runTest {
        val bench = Bench(this, situation(ask()))
        bench.server.plain = Written.Lost
        bench.grants.answer(ask(), granted = false)
        runCurrent()
        assertEquals(Feedback(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning), bench.notice)
        assertNotNull(bench.grants.permission(bench.now!!))
        assertEquals(1, bench.refreshes)
    }

    @Test
    fun `another repository can be read always, but its issues only for this session`() = runTest {
        val issues = askRepo("q2", RepoAccess.create_issues)
        val bench = Bench(this, situation(repo = issues))
        bench.grants.answer(issues, RepoAnswer.Always)
        assertEquals(emptyList(), bench.server.calls)
        bench.now = situation(repo = askRepo())
        bench.grants.answer(askRepo(), RepoAnswer.Always)
        runCurrent()
        assertEquals(listOf("repo q1 Always"), bench.server.calls)
    }

    @Test
    fun `what this app doesn't know can only be denied`() = runTest {
        val gh = ask().copy(permission = GhPermissionRequest.Permission.unknown_default_open_api)
        val repo = askRepo(access = RepoAccess.unknown_default_open_api)
        val bench = Bench(this, situation(gh, repo))
        bench.grants.nameRepo(session())
        bench.grants.answer(gh, granted = true)
        bench.grants.answer(repo, RepoAnswer.Session)
        assertEquals(emptyList(), bench.server.calls)
        bench.grants.answer(gh, granted = false)
        runCurrent()
        bench.grants.answer(repo, RepoAnswer.Deny)
        runCurrent()
        assertEquals(listOf("gh false", "repo q1 Deny"), bench.server.calls)
    }

    @Test
    fun `a stale answer shows beside the request that took its place`() = runTest {
        val bench = Bench(this, situation(repo = askRepo()))
        bench.server.plain = Written.Refused("stale-request", "x")
        bench.grants.answer(askRepo(), RepoAnswer.Session)
        bench.now = situation(repo = askRepo("q2"))
        runCurrent()
        assertEquals(failed(words(R.string.shared_repo_request_stale)), bench.notice)
        bench.server.plain = Written.Refused("resume-needed", "x")
        bench.grants.answer(askRepo("q2"), RepoAnswer.Session)
        runCurrent()
        assertEquals(failed(words(R.string.shared_repo_request_resume)), bench.notice)
    }

    @Test
    fun `a grant is taken back, and a failure shows there`() = runTest {
        val bench = Bench(this, situation(ask()))
        bench.grants.revoke(SharedRepoGrant("acme/api", 1, "operator"))
        runCurrent()
        bench.server.plain = Written.Refused("mint-failed", "")
        bench.grants.revoke(GhGrant(GhGrant.Permission.workflows, 1, "operator"))
        runCurrent()
        assertEquals(listOf("revoke acme/api read", "revoke workflows"), bench.server.calls)
        assertEquals(failed(words(R.string.gh_grant_revoke_failed)), bench.grants.revokeNotice)
        assertNull(bench.notice)
    }

    @Test
    fun `a hold ends as the server says`() = runTest {
        val outcomes =
            mapOf(
                PlanQuotaStatus.started to (R.string.android_quota_started to true),
                PlanQuotaStatus.dismissed to (R.string.android_quota_dismissed to true),
                PlanQuotaStatus.prMinusMerged to (R.string.android_quota_merged to true),
                PlanQuotaStatus.prMinusClosed to (R.string.android_quota_closed to true),
                PlanQuotaStatus.notMinusStalled to (R.string.android_quota_over to true),
                PlanQuotaStatus.skipped to (R.string.gitrail_review_skipped to false),
                PlanQuotaStatus.error to (R.string.gitrail_review_failed to false),
                PlanQuotaStatus.unknown_default_open_api to (R.string.android_quota_failed to false),
            )
        for ((status, expected) in outcomes) {
            val bench = Bench(this, situation(hold = stalled))
            bench.server.quota = Written.Done(status)
            bench.grants.resolve(stalled, resume = true)
            runCurrent()
            assertEquals(words(expected.first), bench.notice?.text, "$status")
            assertEquals(expected.second, bench.grants.hold(bench.now!!) == null, "$status")
        }
    }

    @Test
    fun `a hold that stays shows again`() = runTest {
        val bench = Bench(this, situation(hold = stalled))
        bench.grants.resolve(stalled, resume = false)
        runCurrent()
        assertNull(bench.grants.hold(bench.now!!))
        advanceTimeBy(20_000)
        assertTrue(bench.grants.hold(bench.now!!) != null)
    }
}
