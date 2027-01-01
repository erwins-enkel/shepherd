package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.session
import run.shepherd.android.herd.verdict
import run.shepherd.android.herd.words

/** The cases of `MergeRowRulesTests.swift`. */
class MergeRowRulesTest {
    private val rules = MergeRowRules

    private fun git(fields: String = ""): GitState {
        val extra = if (fields.isEmpty()) "" else ",$fields"
        return ShepherdJson.decodeFromString(
            """{"state":"open","checks":"success","deployConfigured":false,"number":7$extra}"""
        )
    }

    private fun GitState.checks(checks: ChecksState) = copy(checks = checks)

    private fun GitState.merge(status: MergeStateStatus) = copy(mergeStateStatus = status)

    private fun error(head: String = "h", round: Long? = null, at: Long? = null): ReviewVerdict =
        verdict(ReviewDecision.error).copy(headSha = head, errorRound = round, autoRetryAt = at, addressCap = 3)

    private fun facts(git: GitState, verdict: ReviewVerdict? = null, reviewing: Boolean = false, base: String = "main") =
        rules.facts(git, verdict, reviewing, base) { "at $it" }

    @Test
    fun `it shows while a numbered pull request is open or merged`() {
        assertTrue(rules.visible(git()))
        assertTrue(rules.visible(git().copy(state = PrState.merged)))
        assertFalse(rules.visible(git().copy(state = PrState.closed)))
        assertFalse(rules.visible(git().copy(number = null)))
        assertFalse(rules.visible(null))
    }

    @Test
    fun `the first lock that applies is the one named`() {
        fun kind(git: GitState, merging: Boolean = false) = rules.kind(git, merging)
        val red = git().checks(ChecksState.failure)
        val waiting = git().checks(ChecksState.pending)
        assertEquals(MergeKind.Ready, kind(git()))
        assertEquals(MergeKind.Merged, kind(red.copy(state = PrState.merged), merging = true))
        assertEquals(MergeKind.Merging, kind(red.copy(isDraft = true), merging = true))
        assertEquals(MergeKind.Merging, kind(git().copy(inMergeQueue = true)))
        assertEquals(MergeKind.Draft, kind(red.copy(isDraft = true)))
        assertEquals(MergeKind.Conflict, kind(red.merge(MergeStateStatus.dirty)))
        assertEquals(MergeKind.Behind, kind(waiting.merge(MergeStateStatus.behind)))
        assertEquals(MergeKind.CiFailed, kind(red.merge(MergeStateStatus.blocked)))
        assertEquals(MergeKind.CiRunning, kind(waiting.merge(MergeStateStatus.blocked)))
        assertEquals(MergeKind.Protected, kind(git().merge(MergeStateStatus.blocked)))
        // Even a check that GitHub doesn't require.
        assertEquals(MergeKind.CiFailed, kind(red.merge(MergeStateStatus.unstable)))
    }

    @Test
    fun `every lock names its reason`() {
        for (kind in MergeKind.entries - MergeKind.Ready - MergeKind.Merged) assertNotNull(rules.blockedText(kind), "$kind")
        assertNull(rules.blockedText(MergeKind.Ready))
        assertNull(rules.blockedText(MergeKind.Merged))
        assertEquals(words(R.string.gitrail_merge_blocked_pending), rules.blockedText(MergeKind.CiRunning))
        assertEquals(words(R.string.prrow_state_behind, "main"), rules.label(MergeKind.Behind, "main"))
        assertEquals(words(R.string.gitrail_ready_to_merge), rules.label(MergeKind.Ready, "main"))
        assertEquals(emptyList(), facts(git().copy(state = PrState.merged)))
    }

    @Test
    fun `what wasn't measured is left out`() {
        val all = listOf(MergeFact.Id.Ci, MergeFact.Id.Critic, MergeFact.Id.Base, MergeFact.Id.Conflicts)
        val clean = facts(git().merge(MergeStateStatus.clean), verdict(ReviewDecision.commented))
        assertEquals(all, clean.map { it.id })
        assertTrue(clean.all { it.tone == MergeFact.Tone.Ok })
        assertEquals(words(R.string.prrow_fact_base_current, "main"), clean[2].text)
        val unknown = facts(git().checks(ChecksState.none).merge(MergeStateStatus.unknown)).single()
        assertEquals(MergeFact.Id.Ci to MergeFact.Tone.Pending, unknown.id to unknown.tone)
        val behind =
            facts(git().merge(MergeStateStatus.behind).copy(mergeable = true), verdict(ReviewDecision.changes_requested), base = "develop")
        assertEquals(listOf("✓", "✗", "✗", "✓"), behind.map { it.tone.glyph })
        val reviewing = facts(git().merge(MergeStateStatus.dirty), verdict(ReviewDecision.commented), reviewing = true)
        assertEquals(all - MergeFact.Id.Base, reviewing.map { it.id })
        assertEquals(words(R.string.prrow_fact_critic_reviewing), reviewing[1].text)
        assertEquals(MergeFact.Tone.Fail, reviewing[2].tone)
        assertEquals(listOf(MergeFact.Id.Ci), facts(git().copy(mergeable = false, isDraft = true)).map { it.id })
    }

    @Test
    fun `checks are cleared by green ones, or where there are none to wait for`() {
        assertTrue(rules.checksCleared(git()))
        assertTrue(rules.checksCleared(git().checks(ChecksState.none).copy(noCi = true)))
        assertFalse(rules.checksCleared(git().checks(ChecksState.none)))
        assertFalse(rules.checksCleared(git().checks(ChecksState.pending).copy(noCi = true)))
    }

    @Test
    fun `the next step is a button, locked, or left to autopilot`() {
        fun step(kind: MergeKind, autopilot: Boolean = false, reviewing: Boolean = false, live: Boolean = true) =
            rules.nextStep(kind, autopilot, reviewing, live)
        fun locked(action: NextAction, reason: Int) = NextStep(action, NextStep.Mode.Locked, words(reason))
        assertEquals(NextStep(NextAction.FixCi), step(MergeKind.CiFailed))
        assertEquals(
            NextStep(NextAction.FixCi, NextStep.Mode.Passive, words(R.string.prrow_passive_ci)),
            step(MergeKind.CiFailed, autopilot = true, reviewing = true, live = false),
        )
        assertEquals(
            locked(NextAction.FixCi, R.string.prrow_locked_critic),
            step(MergeKind.CiFailed, reviewing = true, live = false),
        )
        assertEquals(locked(NextAction.FixCi, R.string.prrow_locked_not_live), step(MergeKind.CiFailed, live = false))
        for (kind in listOf(MergeKind.Behind, MergeKind.Conflict)) {
            assertEquals(NextStep(NextAction.Rebase), step(kind, reviewing = true))
            assertEquals(NextStep.Mode.Passive, step(kind, autopilot = true).mode)
            assertEquals(locked(NextAction.Rebase, R.string.prrow_locked_not_live), step(kind, live = false))
        }
        assertEquals(NextStep(NextAction.End), step(MergeKind.Merged, autopilot = true, reviewing = true, live = false))
        for (kind in listOf(MergeKind.Ready, MergeKind.CiRunning, MergeKind.NoChecks, MergeKind.Draft, MergeKind.Protected, MergeKind.Merging))
            assertEquals(NextAction.Merge, step(kind).action)
    }

    @Test
    fun `only an agent that runs takes a message`() {
        for (status in listOf(SessionStatus.running, SessionStatus.idle, SessionStatus.blocked)) {
            val session = session(status = status)
            assertTrue(rules.agentLive(session, null))
            assertTrue(rules.agentLive(session, true))
            assertFalse(rules.agentLive(session, false))
        }
        val done = session(status = SessionStatus.done)
        assertTrue(rules.agentLive(done, true))
        assertFalse(rules.agentLive(done, null))
        assertFalse(rules.agentLive(done, false))
        assertFalse(rules.agentLive(session(status = SessionStatus.archived), true))
        assertFalse(rules.agentLive(session(status = SessionStatus.running).copy(terminal = true), true))
    }

    @Test
    fun `the agent gets the web's words`() {
        val red = git().checks(ChecksState.failure).copy(headSha = "abcdef1234")
        assertEquals(
            "Shepherd: CI is failing on PR #7 (head abcdef1): run `gh pr checks 7` once for the failing checks. Read the logs with " +
                "`gh run view <run-id> --log-failed`, fix the root cause, rebase onto your PR's base and push. " +
                "Don't watch the new run — Shepherd steers you when it finishes.",
            rules.steer(NextAction.FixCi, red, "main"),
        )
        assertEquals(
            "Shepherd: your PR is behind main. Fetch origin and rebase your branch onto origin/main (never merge it in) " +
                "and push with --force-with-lease.",
            rules.steer(NextAction.Rebase, git().merge(MergeStateStatus.behind), "main"),
        )
        assertEquals(
            "Shepherd: your PR is in conflict with dev. Fetch origin and rebase your branch onto origin/dev (never merge it in), " +
                "resolve the conflicts and push with --force-with-lease.",
            rules.steer(NextAction.Rebase, git().merge(MergeStateStatus.dirty), "dev"),
        )
        assertNull(rules.steer(NextAction.End, red, "main"))
        assertNull(rules.steer(NextAction.Merge, red, "main"))
    }

    @Test
    fun `missing checks lock the merge, unless there is no CI`() {
        val none = git().checks(ChecksState.none).copy(kind = ForgeKind.github)
        assertEquals(MergeKind.NoChecks, rules.kind(none.merge(MergeStateStatus.clean), false))
        assertEquals(words(R.string.prrow_fact_ci_no_checks), facts(none).single().text)
        assertEquals(MergeKind.NoChecks, rules.kind(none.merge(MergeStateStatus.blocked), false))
        for (free in listOf(none.copy(noCi = true), none.copy(kind = ForgeKind.gitea), none.copy(kind = ForgeKind.local))) {
            assertEquals(MergeKind.Ready, rules.kind(free, false))
            assertEquals(words(R.string.prrow_fact_ci_none), facts(free).single().text)
        }
        assertEquals(MergeKind.NoChecks, rules.kind(git().checks(ChecksState.unknown_default_open_api), false))
    }

    @Test
    fun `a critic that failed on this head locks the merge`() {
        val clean = git().merge(MergeStateStatus.clean).copy(headSha = "h")
        assertNotNull(rules.criticRetry(error(), "h"))
        assertNull(rules.criticRetry(error("old"), "h"))
        assertNull(rules.criticRetry(verdict(ReviewDecision.commented).copy(headSha = "h"), "h"))
        assertNull(rules.criticRetry(error(), null))
        assertEquals(MergeKind.ReviewFailed, rules.kind(clean, false, criticFailed = true))
        assertEquals(MergeKind.Reviewing, rules.kind(clean, false, reviewing = true, criticFailed = true))
        assertEquals(MergeKind.CiFailed, rules.kind(clean.checks(ChecksState.failure), false, criticFailed = true))
        assertEquals(MergeKind.Protected, rules.kind(clean.merge(MergeStateStatus.blocked), false, criticFailed = true))
    }

    @Test
    fun `a review is only awaited where the critic is known to be on`() {
        fun critic(on: Boolean?, reviewing: Boolean = false, verdict: ReviewVerdict? = null) =
            rules.facts(git(), verdict, reviewing, "main", on) { "" }.singleOrNull { it.id == MergeFact.Id.Critic }?.text
        assertEquals(words(R.string.prrow_fact_critic_pending), critic(true))
        assertNull(critic(false))
        assertNull(critic(null))
        assertEquals(words(R.string.prrow_fact_critic_reviewing), critic(true, reviewing = true))
        assertEquals(words(R.string.prrow_fact_critic_reviewed), critic(true, verdict = verdict(ReviewDecision.commented)))
    }

    /** The cases of `pr-action-row.test.ts`. */
    @Test
    fun `a running review keeps the locks before it`() {
        val clean = git().merge(MergeStateStatus.clean).copy(kind = ForgeKind.github, mergeable = true)
        for ((pr, kind) in
            listOf(
                clean.copy(state = PrState.merged) to MergeKind.Merged,
                clean.copy(isDraft = true) to MergeKind.Draft,
                clean.merge(MergeStateStatus.dirty).copy(mergeable = false) to MergeKind.Conflict,
                clean.merge(MergeStateStatus.behind) to MergeKind.Behind,
                clean.checks(ChecksState.failure) to MergeKind.CiFailed,
                clean.checks(ChecksState.pending) to MergeKind.CiRunning,
                clean.checks(ChecksState.none) to MergeKind.NoChecks,
                clean.merge(MergeStateStatus.blocked) to MergeKind.Protected,
                clean to MergeKind.Reviewing,
            )) assertEquals(kind, rules.kind(pr, merging = false, reviewing = true))
        assertEquals(MergeKind.Merging, rules.kind(clean, merging = true, reviewing = true, criticFailed = true))
        val gitea = clean.copy(kind = ForgeKind.gitea, mergeStateStatus = null)
        assertEquals(MergeKind.CiRunning, rules.kind(gitea.checks(ChecksState.pending), false))
    }

    @Test
    fun `the button says where the work lands`() {
        assertEquals(R.string.prbadge_merge, rules.mergeLabel(git(), epicChild = false))
        assertEquals(R.string.gitrail_merge_into_epic, rules.mergeLabel(git(), epicChild = true))
        assertEquals(R.string.gitrail_merge_locally, rules.mergeLabel(git().copy(kind = ForgeKind.local), epicChild = true))
        assertTrue(rules.epicChild(session().copy(epicParent = 7)))
        assertTrue(rules.epicChild(session().copy(baseBranch = "epic/7-x")))
        assertFalse(rules.epicChild(session()))
        assertFalse(rules.epicChild(session().copy(baseBranch = "epic/later")))
    }

    @Test
    fun `the method is the server's, if it says so`() {
        assertEquals(MergeMethod.rebase, git(""""mergeMethod":"rebase"""").mergeMethod)
        assertNull(git().mergeMethod)
    }

    @Test
    fun `a failed critic says when the server tries again`() {
        fun critic(verdict: ReviewVerdict) =
            facts(git().copy(headSha = "h"), verdict).single { it.id == MergeFact.Id.Critic }.text
        assertEquals(CriticRetry(5, 1, 3), rules.criticRetry(error(round = 1, at = 5), "h"))
        assertEquals(words(R.string.prrow_fact_critic_error_retry, "at 5", 1, 3), critic(error(round = 1, at = 5)))
        assertEquals(words(R.string.prrow_fact_critic_error_exhausted), critic(error(round = 3)))
        assertEquals(words(R.string.prrow_fact_critic_error), critic(error()))
        assertEquals(words(R.string.prrow_fact_critic_error), critic(error("old", round = 1, at = 5)))
    }

    @Test
    fun `the logs are the failed job's, or the list of checks`() {
        fun red(job: String, url: String = "https://github.com/o/r/pull/7") =
            git(""""url":"$url","jobs":[{"name":"CI","state":"failure","startupFailure":true,"url":"$job"}]""")
        val run = "https://github.com/o/r/actions/runs/42"
        assertEquals(run, rules.logsUrl(red(run)))
        assertEquals("https://github.com/o/r/pull/7/checks", rules.logsUrl(red("javascript:alert(1)")))
        assertEquals("https://github.com/o/r/pull/7/checks", rules.logsUrl(git(""""url":"https://github.com/o/r/pull/7/"""")))
        assertNull(rules.logsUrl(git(""""url":"javascript:alert(1)"""")))
        assertNull(rules.logsUrl(git()))
    }
}
