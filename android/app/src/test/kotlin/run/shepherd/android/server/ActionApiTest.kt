package run.shepherd.android.server

import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.SocketEffect
import okhttp3.OkHttpClient
import run.shepherd.android.R
import run.shepherd.android.api.models.ComposeReplaceRequest
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PrReviewTrigger
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.SessionMoveRequest
import run.shepherd.android.api.models.SessionMoveRequestTarget
import run.shepherd.android.client.shepherdApi
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.herd.words

class ActionApiTest {
    private val server = FakeShepherd()
    private val http = OkHttpClient.Builder().callTimeout(500, TimeUnit.MILLISECONDS).build()
    private val once = shepherdApi(server.url, http.sendingOnce(REPLY_LIMIT))
    private var expired = 0
    private val api = ActionApi(shepherdApi(server.url, http), once, once) { expired++ }

    @AfterTest fun stop() = server.close()

    private fun <T> call(block: suspend ActionApi.() -> T): T = runBlocking { api.block() }

    private fun body() = server.requests().last().second.body?.utf8()

    private val s1 = "/api/sessions/s1"
    private val git = """{"state":"open","checks":"success","deployConfigured":false}"""

    @Test
    fun `the plain writes send only what is meant`() {
        server.on("POST $s1/interrupt", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { stop("s1") })
        server.on("POST $s1/resume", 200, sessionJson("s1"))
        assertEquals(Written.Done(Unit), call { resume("s1") })
        assertEquals("""{"force":true}""", body())
        server.on("POST $s1/ready", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { ready("s1", false) })
        assertEquals("""{"ready":false}""", body())
        server.on("POST $s1/shelve", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { shelve("s1", true) })
        assertEquals("""{"shelved":true}""", body())
        server.on("POST $s1/shelve", 404, """{"error":"not found"}""")
        assertTrue(call { shelve("s1", false) } is Written.Refused)
        assertEquals("""{"shelved":false}""", body())
        server.on("PUT $s1/autopilot", 200, sessionJson("s1"))
        assertEquals(Written.Done(Unit), call { autopilot("s1", true) })
        assertEquals("""{"enabled":true}""", body())
        server.on("PUT $s1/automerge", 200, sessionJson("s1"))
        assertEquals(Written.Done(Unit), call { autoMerge("s1", false) })
        assertEquals("""{"enabled":false}""", body())
        server.on("POST $s1/relaunch", 201, """{"session":${sessionJson("s2")},"archived":true}""")
        assertEquals("s2", (call { relaunch("s1", RelaunchRequest(prompt = "x")) } as Written.Done).value.session.id)
        assertEquals("""{"prompt":"x"}""", body())
        server.on("DELETE $s1", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { archive("s1", listOf("k")) })
        assertEquals("""{"reap":["k"]}""", body())
        call { archive("s1", null) }
        assertEquals("{}", body())
    }

    @Test
    fun `restarting CI names the job, and the steers are read`() {
        server.on("POST $s1/ci/restart", 202, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { restartCi("s1", "verify / tests") })
        assertEquals("""{"job":"verify / tests"}""", body())
        server.on("POST $s1/ci/restart", 400, """{"error":"unsupported"}""")
        assertEquals(Written.Refused(null, "unsupported"), call { restartCi("s1", "x") })
        server.on("GET $s1/steer-log", 200, """[{"ts":1,"kind":"ci_fix","headSha":"a"},{"ts":2,"kind":"operator"}]""")
        assertEquals(listOf("ci_fix" to "a", "operator" to null), call { steerLog("s1") }.map { it.kind to it.headSha })
    }

    @Test
    fun `a recap that wasn't started is a failure`() {
        val route = "POST $s1/recap/regenerate"
        server.on(route, 202, """{"ok":true,"status":"started"}""")
        assertEquals(Written.Done(Unit), call { recap("s1") })
        server.on(route, 202, """{"ok":true,"status":"error"}""")
        assertEquals(Written.Refused(null), call { recap("s1") })
    }

    @Test
    fun `a refusal keeps Shepherd's words`() {
        server.on("POST $s1/rename", 409, """{"error":"name_taken"}""")
        assertEquals(Written.Refused(null, "name_taken"), call { rename("s1", "x") })
        server.on("POST $s1/rename", 401, refusal("unauthorized"))
        call { rename("s1", "x") }
        assertEquals(1, expired)
    }

    @Test
    fun `a server error means what its call says`() {
        fun <T> fails(route: String, body: String, call: suspend ActionApi.() -> Written<T>): Written<T> {
            server.on(route, if (route.startsWith("DELETE")) 500 else 502, body)
            return call(call)
        }
        val plain = refusal("boom")
        val refused = Written.Refused(null, "boom")
        val relaunch = "POST $s1/relaunch"
        val replace = "POST $s1/replace"
        val merge = "POST $s1/git/merge"
        assertEquals(refused, fails(relaunch, plain) { relaunch("s1", RelaunchRequest()) })
        assertEquals(refused, fails("DELETE $s1", plain) { archive("s1", null) })
        assertEquals(Written.Lost, fails("DELETE $s1", "<html/>") { archive("s1", null) })
        assertEquals(Written.Lost, fails(replace, plain) { replace("s1", ComposeReplaceRequest()) })
        val unresolved = """{"error":"x","code":"issue_unresolved"}"""
        assertEquals(Written.Refused("issue_unresolved", "x"), fails(replace, unresolved) { replace("s1", ComposeReplaceRequest()) })
        for (code in listOf("merge_enqueued", "merge_pending"))
            assertEquals(
                Written.Done(MergeStep.InProgress),
                fails(merge, """{"error":"x","code":"$code"}""") { merge("s1", MergeConfirmation()) },
            )
        assertEquals(
            Written.Done(MergeStep.Unclear("boom")),
            fails(merge, plain) { merge("s1", MergeConfirmation()) },
        )
        assertEquals(Written.Lost, fails(merge, "<html/>") { merge("s1", MergeConfirmation()) })
        assertEquals(refused, fails("POST $s1/review-pr", plain) { review("s1") })
        assertEquals(Written.Lost, fails("POST $s1/git/close", plain) { close("s1") })
        assertEquals(Written.Lost, fails("POST $s1/interrupt", plain) { stop("s1") })
    }

    private val toMac = SessionMoveRequest(SessionMoveRequestTarget("mac"), model = "opus")

    @Test
    fun `a move names its machine, and is done when the session runs or waits there`() {
        val route = "POST $s1/move"
        server.on(route, 201, """{"session":${sessionJson("s2")},"archived":true}""")
        assertEquals("s2", (call { move("s1", toMac) } as Written.Done).value.session?.id)
        assertEquals("""{"target":{"instanceId":"mac"},"model":"opus"}""", body())
        server.on(route, 200, """{"held":true,"id":"d1","count":1,"archived":false}""")
        val held = (call { move("s1", toMac) } as Written.Done).value
        assertEquals(listOf(true, false), listOf(held.held, held.archived))
        server.on(route, 200, """{"archived":true}""")
        assertEquals(Written.Lost, call { move("s1", toMac) }, "neither")
    }

    @Test
    fun `a move is refused only where nothing can run on the other machine`() {
        fun fails(status: Int, code: String): Written<*> {
            server.on("POST $s1/move", status, """{"error":"x","code":"$code"}""")
            return call { move("s1", toMac) }
        }
        for ((status, code) in listOf(409 to "move_merging", 422 to "move_no_branch", 502 to "handoff_push_failed", 502 to "handoff_commit_failed", 502 to "issue_unresolved"))
            assertEquals(Written.Refused(code, "x"), fails(status, code))
        for ((status, code) in listOf(422 to "remote_rejected", 502 to "remote_upload_failed", 502 to "remote_clone_failed"))
            assertEquals(code, (fails(status, code) as Written.Refused).machine?.code)
        for ((status, code) in listOf(504 to "move_target_unknown", 500 to "move_failed"))
            assertEquals(Written.Lost, fails(status, code), code)
        server.on("POST $s1/move", 500, refusal("boom"))
        assertEquals(Written.Lost, call { move("s1", toMac) })
    }

    @Test
    fun `a merge confirms the pull request it was shown`() {
        server.on("POST $s1/git/merge", 200, git)
        assertEquals(Written.Done(MergeStep.Merged), call { merge("s1", MergeConfirmation(headSha = "h")) })
        assertEquals("""{"deleteBranch":true,"confirm":{"headSha":"h"}}""", body())
        server.on("POST $s1/git/merge", 409, """{"error":"x","code":"merge_confirm_stale"}""")
        assertEquals(Written.Refused("merge_confirm_stale", "x"), call { merge("s1", MergeConfirmation()) })
        call { merge("s1", MergeConfirmation(), MergeMethod.squash, deleteBranch = false) }
        assertEquals("""{"method":"squash","deleteBranch":false,"confirm":{}}""", body())
    }

    @Test
    fun `review comments are refused in their own way`() {
        val send = "POST $s1/review-feedback/send"
        server.on(send, 200, """{"sent":true}""")
        assertEquals(Written.Done(Unit), call { sendComments("s1", listOf("a")) })
        assertEquals("""{"ids":["a"]}""", body())
        server.on(send, 409, """{"sent":false,"reason":"busy"}""")
        assertEquals(Written.Refused("busy"), call { sendComments("s1", listOf("a")) })
        server.on(send, 409, refusal("remote_unsupported"))
        assertEquals(Written.Refused(null, "remote_unsupported"), call { sendComments("s1", listOf("a")) })
        server.on(send, 409, "<html/>")
        assertEquals(Written.Lost, call { sendComments("s1", listOf("a")) })
        server.on("POST $s1/review-feedback/dismiss", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { dismissComments("s1", listOf("a", "b")) })
        assertEquals("""{"ids":["a","b"]}""", body())
    }

    @Test
    fun `a sign-off names its head, and is told when that is an old one`() {
        val route = "POST $s1/signoff-protected-paths"
        server.on(route, 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { signOff("s1", "h") })
        assertEquals("""{"headSha":"h"}""", body())
        val old = "headSha is not the PR's current head"
        server.on(route, 409, refusal(old))
        assertEquals(Written.Refused(HEAD_MOVED, old), call { signOff("s1", "h") })
        server.on(route, 404, refusal("session not found"))
        assertEquals(Written.Refused(null, "session not found"), call { signOff("s1", "h") })
    }

    @Test
    fun `reviews, steps and artifacts`() {
        server.on("POST $s1/review-pr", 202, """{"ok":true,"status":"skipped"}""")
        assertEquals(Written.Done(PrReviewTrigger.skipped), call { review("s1") })
        server.on("POST $s1/ack-manual-steps", 200, """{"ok":true}""")
        assertEquals(Written.Done(Unit), call { acknowledgeSteps("s1") })
        val record =
            """{"sessionId":"s1","desig":"T","repoPath":"/a","prNumber":7,"prTitle":"Ship","steps":[],"trackingIssueUrl":null,
                "trackingIssueNumber":null,"createdAt":1,"updatedAt":1,"clearedAt":null}"""
        server.on("POST /api/manual-steps/s1/steps/one", 200, record)
        assertEquals(Written.Done(Unit), call { tickStep("s1", "one", true) })
        assertEquals("""{"done":true}""", body())
        server.on("PUT $s1/artifacts/hidden", 200, """{"id":"s1","artifacts":[],"hiddenAt":1}""")
        assertEquals(Written.Done(Unit), call { hideArtifacts("s1") })
    }

    @Test
    fun `the steps of a pull request send only what is meant`() {
        server.on("POST $s1/git/pr", 200, git)
        assertEquals(Written.Done(Unit), call { openPr("s1") })
        assertEquals("{}", body())
        server.on("POST $s1/git/pr", 409, refusal("no commits to merge"))
        assertEquals(Written.Refused(null, "no commits to merge"), call { openPr("s1") })
        server.on("POST $s1/git/pr", 502, refusal("boom"))
        assertEquals(Written.Lost, call { openPr("s1") }, "it may have been opened")
        server.on("POST $s1/git/draft", 200, git)
        assertEquals(Written.Done(Unit), call { setDraft("s1", true) })
        server.on("POST $s1/git/ready", 409, """{"error":"wait","code":"draft_awaiting_signoff"}""")
        assertEquals(Written.Refused("draft_awaiting_signoff", "wait"), call { setDraft("s1", false) })
    }

    @Test
    fun `a refused review request says why, although it has only a code`() {
        val route = "POST $s1/git/request-review"
        fun ask(code: Int, body: String): Written<Unit> {
            server.on(route, code, body)
            return call { requestReview("s1", 42, "grace") }
        }
        assertEquals(Written.Done(Unit), ask(200, """{"ok":true,"refreshPending":true}"""))
        assertEquals("""{"prNumber":42,"reviewer":"grace"}""", body())
        val codes =
            mapOf(
                400 to "review_request_unsupported",
                403 to "review_request_forbidden",
                409 to "review_request_stale",
                422 to "review_request_invalid_reviewer",
                502 to "review_request_failed",
            )
        for ((status, code) in codes) assertEquals(Written.Refused(code, code), ask(status, """{"code":"$code"}"""))
        assertEquals(Written.Refused(null, "not found"), ask(404, refusal("not found")))
        for ((status, body) in listOf(403 to "<html/>", 502 to refusal("boom"), 502 to "<html/>"))
            assertEquals(Written.Lost, ask(status, body))
        assertEquals(0, expired)
        assertEquals(Written.Refused(null, "unauthorized"), ask(401, refusal("unauthorized")))
        assertEquals(1, expired)
    }

    @Test
    fun `a list of reviewers is told from a refusal and a failure`() {
        val route = "GET $s1/git/reviewers"
        val options =
            """{"logins":["ada"],"unavailable":false,"prNumber":42,"repoSlug":null,"isFork":false,"requestedReviewers":[],
                "authorLogin":null,"defaultReviewer":null,"isDraft":false}"""
        server.on(route, 200, options)
        assertEquals(listOf("ada"), (call { reviewers("s1") } as ReviewerList.Listed).options.logins)
        server.on(route, 409, """{"code":"review_request_stale"}""")
        assertEquals(ReviewerList.Refused("review_request_stale"), call { reviewers("s1") })
        for ((status, body) in listOf(404 to refusal("not found"), 502 to """{"code":"review_request_failed"}""", 200 to "<html/>", 409 to far("remote_owner_changed"), 502 to far("machine_timeout"))) {
            server.on(route, status, body)
            assertFailsWith<ServerProblemException> { call { reviewers("s1") } }
        }
        server.on(route, 401, refusal("unauthorized"))
        assertFailsWith<ServerProblemException> { call { reviewers("s1") } }
        assertEquals(1, expired)
    }

    @Test
    fun `a lost answer isn't asked for again`() {
        server.on("DELETE $s1") { MockResponse.Builder().onResponseStart(SocketEffect.CloseSocket()).build() }
        assertEquals(Written.Lost, call { archive("s1", null) })
        assertEquals(1, server.requests().size)
        server.close()
        assertEquals(Written.Offline, call { archive("s1", null) })
    }

    @Test
    fun `a repository without a forge is told from a failed read`() {
        val route = "GET $s1/git"
        server.on(route, 200, git)
        assertEquals(PrState.`open`, call { git("s1") }?.state)
        server.on(route, 404, refusal("no forge for this repo"))
        assertNull(call { git("s1") })
        for ((code, body) in listOf(404 to refusal("not found"), 404 to "<html/>", 502 to refusal("boom"))) {
            server.on(route, code, body)
            assertFailsWith<ServerProblemException> { call { git("s1") } }
        }
    }

    private fun far(code: String, reason: String? = null) =
        """{"error":"x","code":"$code","machine":"MacBook"${reason?.let { ""","reason":"$it"""" }.orEmpty()}}"""

    /** Every write whose own rule for a server error must not decide about a machine's failure. */
    private val passedOn: Map<String, suspend ActionApi.() -> Written<*>> =
        mapOf(
            "POST $s1/git/merge" to { merge("s1", MergeConfirmation()) },
            "DELETE $s1" to { archive("s1", null) },
            "POST $s1/relaunch" to { relaunch("s1", RelaunchRequest()) },
            "POST $s1/replace" to { replace("s1", ComposeReplaceRequest()) },
            "POST $s1/review-pr" to { review("s1") },
            "POST $s1/interrupt" to { stop("s1") },
            "POST $s1/review-feedback/send" to { sendComments("s1", listOf("a")) },
            "POST $s1/git/pr" to { openPr("s1") },
            "POST $s1/git/draft" to { setDraft("s1", true) },
            "POST $s1/git/close" to { close("s1") },
            "POST $s1/git/request-review" to { requestReview("s1", 42, "grace") },
        )

    @Test
    fun `only a machine that surely got nothing makes a write a refusal`() {
        fun outcome(route: String, status: Int, body: String): Written<*> {
            server.on(route, status, body)
            return runBlocking { passedOn.getValue(route).invoke(api) }
        }
        for (route in passedOn.keys) {
            val nothing =
                mapOf(
                    far("machine_unreachable", "disconnected") to words(R.string.remote_action_unreachable, "MacBook"),
                    far("machine_unauthorized", "token_rejected") to words(R.string.remote_action_unauthorized, "MacBook"),
                )
            for ((body, why) in nothing) assertEquals(why, (outcome(route, 502, body) as? Written.Refused)?.notPassedOn, "$route $body")
            val open = listOf("machine_timeout" to "timeout", "machine_unreachable" to "network", "machine_unreachable" to "bad_response")
            for ((code, reason) in open) assertEquals(Written.Lost, outcome(route, 502, far(code, reason)), "$route $code $reason")
            assertEquals(Written.Lost, outcome(route, 502, far("machine_new")), route)
            val moved = words(R.string.remote_plan_changed)
            for (code in listOf("remote_owner_changed", "remote_ambiguous"))
                assertEquals(moved, (outcome(route, 409, far(code)) as? Written.Refused)?.notPassedOn, "$route $code")
            val unsupported = words(R.string.remote_action_unsupported, "MacBook")
            assertEquals(unsupported, (outcome(route, 409, far("remote_unsupported")) as? Written.Refused)?.notPassedOn, route)
        }
        assertEquals(0, expired)
    }

    @Test
    fun `a machine's own lists are asked for by its name`() {
        val theirs = ActionApi(shepherdApi(server.url, http), once, once, "mac") { expired++ }
        server.on("GET /api/repos", 200, """{"repos":[],"recentWindowDays":14}""")
        runBlocking {
            theirs.repos()
            api.repos()
        }
        assertEquals(listOf("mac", null), server.requests().map { it.second.url.queryParameter("host") })
    }

    @Test
    fun `a replaced session of a machine is read with its machine`() {
        val answer = """{"session":{"host":{"instanceId":"mac","name":"MacBook","platform":"macos"},${sessionJson("s1").drop(1)}}"""
        server.on("POST $s1/replace", 200, answer)
        val replaced = call { replace("s1", ComposeReplaceRequest()) } as Written.Done
        assertEquals("mac", replaced.value.host?.instanceId)
    }
}
