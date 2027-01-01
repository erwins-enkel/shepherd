package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.BlockReason
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrReviewState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionActivitySignal
import run.shepherd.android.api.models.SessionLaunchMetadata
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson

/** The cases of `SessionBadgesTests.swift`, `HerdBadgesCoreTests.swift` and the autopilot ones of `HerdBadgesTests.swift`. */
class SessionBadgesTest {
    private val open = git().copy(number = 42)

    private fun quota(kind: BlockReason.QuotaKind) =
        BlockReason(BlockReason.Shape.quota, emptyList(), emptyList(), quotaKind = kind)

    private fun ids(session: Session, block: BlockReason? = null) = SessionBadges.items(session, block).map { it.id }

    @Test
    fun `only the flags that are set get a badge`() {
        assertEquals(emptyList(), ids(session()))
        val all =
            session()
                .copy(research = true, terminal = true, autopilotPaused = true, manualSteps = List(3) { emptyMap() })
        assertEquals(listOf("research", "terminal", "needs-you", "manual-steps"), ids(all))
        assertEquals(words(R.string.unitrow_manual_steps, 3), SessionBadges.items(all).last().text)
    }

    @Test
    fun `a quota comes before needs-you, and the plan's is none`() {
        val paused = session().copy(autopilotPaused = true)
        assertEquals(listOf("quota", "needs-you"), ids(paused, quota(BlockReason.QuotaKind.review)))
        assertEquals(emptyList(), ids(session(), quota(BlockReason.QuotaKind.plan)))
    }

    @Test
    fun `the sandbox badge names the protection and what is missing`() {
        fun badge(change: Session.() -> Session) =
            SessionBadges.items(session().change()).firstOrNull { it.id == "sandbox" }?.let { it.text to it.tint }
        assertNull(badge { this })
        assertEquals(
            words(R.string.session_sandbox_standard_label) to Tint.Muted,
            badge { copy(sandboxApplied = SandboxProfile.standard) },
        )
        assertEquals(
            words(R.string.session_sandbox_autonomous_label) to Tint.Muted,
            badge { copy(sandboxApplied = SandboxProfile.autonomous) },
        )
        assertEquals(
            words(R.string.session_sandbox_egress_degraded_label) to Tint.Amber,
            badge { copy(sandboxApplied = SandboxProfile.autonomous, egressDegraded = true) },
        )
        assertEquals(
            words(R.string.session_sandbox_degraded_label) to Tint.Amber,
            badge { copy(sandboxApplied = SandboxProfile.autonomous, egressDegraded = true, sandboxDegraded = true) },
        )
        assertNull(badge { copy(sandboxApplied = SandboxProfile.trusted) })
        assertEquals(
            words(R.string.session_sandbox_unconfined_label) to Tint.Amber,
            badge { copy(sandboxApplied = SandboxProfile.trusted, auto = true) },
        )
    }

    @Test
    fun `the CLI shows only when the sessions differ`() {
        val legacy = session().copy(agentProvider = null)
        val claude = session().copy(agentProvider = AgentProvider.claude)
        val codex = session().copy(agentProvider = AgentProvider.codex)
        assertFalse(SessionBadges.showsCli(emptyList()))
        assertFalse(SessionBadges.showsCli(listOf(claude, legacy)))
        assertFalse(SessionBadges.showsCli(listOf(codex, codex)))
        assertTrue(SessionBadges.showsCli(listOf(legacy, codex)))
        for ((row, text) in listOf(legacy to R.string.clibadge_label_claude, codex to R.string.clibadge_label_codex)) {
            assertEquals(words(text), SessionBadges.items(row, showCli = true).single().text)
            assertTrue(SessionBadges.items(row).isEmpty())
        }
    }

    @Test
    fun `an issue needs a number and links only to the web`() {
        val git = open.copy(issueUrl = "https://forge.example/issues/7")
        assertNull(SessionBadges.issue(session(), git))
        val row = session().copy(issueNumber = 7)
        assertEquals(words(R.string.issuebadge_label, 7), SessionBadges.issue(row, null)?.text)
        assertNull(SessionBadges.issue(row, null)?.link)
        assertEquals("https://forge.example/issues/7", SessionBadges.issue(row, git)?.link?.url)
        for (url in listOf("javascript:alert(1)", "intent://scan", "https://", ""))
            assertNull(SessionBadges.issue(row, git.copy(issueUrl = url))?.link)
    }

    @Test
    fun `the issue link comes from the launch data first, then from git`() {
        fun launched(metadata: String) =
            session().copy(issueNumber = 7, launchMetadata = ShepherdJson.decodeFromString<SessionLaunchMetadata>(metadata))
        fun link(session: Session, git: GitState? = null) = SessionBadges.issue(session, git)?.link?.url
        val git = open.copy(issueUrl = "https://forge.example/issues/7")
        val launch = "https://launch.example/issues/7"
        val row = launched("""{"issue":{"number":7,"title":"Fix it","url":"$launch"}}""")
        assertEquals(launch, link(row))
        assertEquals(launch, link(row, git))
        assertNull(SessionBadges.issue(row.copy(issueNumber = null), git))
        for (without in listOf("""{"issue":{"url":"javascript:alert(1)"}}""", """{"issue":null}""", """{"issue":{}}""", "{}")) {
            assertNull(link(launched(without)), without)
            assertEquals(git.issueUrl, link(launched(without), git), without)
        }
    }

    @Test
    fun `the pull request carries CI, review, draft and stale marks`() {
        assertNull(SessionBadges.pr(null))
        assertNull(SessionBadges.pr(git(PrState.none)))
        val changes = open.copy(checks = ChecksState.failure, latestReview = review(PrReviewState.changes_requested))
        val draft = assertNotNull(SessionBadges.pr(changes.copy(isDraft = true)))
        assertEquals(words(R.string.prbadge_open, 42), draft.text)
        assertEquals(listOf("ci", "review", "draft"), draft.markers.map { it.id })
        assertEquals(Tint.Red, draft.markers[0].tint)
        assertEquals(words(R.string.prbadge_review_changes), draft.markers[1].text)
        fun last(git: GitState) = SessionBadges.pr(git)?.markers?.last()?.text
        assertEquals(words(R.string.prbadge_behind), last(changes.copy(mergeStateStatus = MergeStateStatus.behind)))
        val dirty = changes.copy(mergeStateStatus = MergeStateStatus.dirty)
        assertEquals(words(R.string.prbadge_conflict), last(dirty))
        assertEquals(
            listOf("review", "stale"),
            SessionBadges.pr(dirty.copy(checks = ChecksState.none))?.markers?.map { it.id },
        )
        for (state in listOf(PrState.merged, PrState.closed))
            assertEquals(listOf("review"), SessionBadges.pr(dirty.copy(state = state))?.markers?.map { it.id })
    }

    @Test
    fun `an unknown CI state stays visible`() {
        val badge = SessionBadges.pr(open.copy(checks = ChecksState.unknown_default_open_api))
        assertEquals(
            words(R.string.gitrail_ci_status, words(R.string.android_unknown)),
            badge?.markers?.single()?.text,
        )
    }

    @Test
    fun `finished pull requests keep their number, and only safe numbered ones link`() {
        val url = "https://forge.example/pull/42"
        val merged = assertNotNull(SessionBadges.pr(open.copy(state = PrState.merged, url = url)))
        assertEquals(words(R.string.prbadge_merged_pr, 42), merged.text)
        assertEquals(BadgeLink(url, words(R.string.prbadge_merged_open_label, 42)), merged.link)
        val closed = SessionBadges.pr(open.copy(state = PrState.closed, url = url))
        assertEquals(words(R.string.prbadge_closed_pr, 42), closed?.text)
        assertEquals(words(R.string.prbadge_closed_open_label, 42), closed?.link?.label)
        assertEquals(words(R.string.native_ios_epic_open_pr, 42), SessionBadges.pr(open.copy(url = url))?.link?.label)
        val unsafe = SessionBadges.pr(open.copy(checks = ChecksState.failure, url = "javascript:alert(1)"))
        assertNull(unsafe?.link)
        assertEquals(listOf("ci"), unsafe?.markers?.map { it.id })
        val unnumbered = SessionBadges.pr(open.copy(state = PrState.merged, url = url, number = null))
        assertEquals(words(R.string.prbadge_merged), unnumbered?.text)
        assertNull(unnumbered?.link)
    }

    @Test
    fun `the critic shows one verdict, round, final, stalled or reviewing label`() {
        fun critic(verdict: run.shepherd.android.api.models.ReviewVerdict?, reviewing: Boolean = false, now: Long = 1_050) =
            SessionBadges.critic(verdict, reviewing, now)?.let { it.text to it.tint }
        assertNull(critic(null))
        for ((decision, text) in
            listOf(
                ReviewDecision.changes_requested to R.string.criticbadge_changes,
                ReviewDecision.commented to R.string.criticbadge_commented,
                ReviewDecision.error to R.string.criticbadge_error,
            )) {
            val fresh = verdict(decision).copy(addressRound = 0)
            assertEquals(words(text), critic(fresh)?.first)
            assertEquals(words(R.string.criticbadge_reviewing), critic(fresh, reviewing = true)?.first)
        }
        val over = verdict().copy(addressRound = 9, finalRoundTimeoutMs = 100, updatedAt = 1_000)
        val stalled = words(R.string.criticbadge_stalled) to Tint.Red
        val reviewing = words(R.string.criticbadge_reviewing) to Tint.Amber
        assertEquals(stalled, critic(over))
        val final = over.copy(finalRoundPending = true)
        for (running in listOf(false, true)) {
            assertEquals(words(R.string.criticbadge_final) to Tint.Amber, critic(final, running))
            assertEquals(if (running) reviewing else stalled, critic(final, running, now = 1_101))
            assertEquals(words(R.string.criticbadge_round, 2, 3), critic(over.copy(addressRound = 2), running)?.first)
        }
        val failing = over.copy(decision = ReviewDecision.error, findings = emptyList())
        assertEquals(words(R.string.criticbadge_round, 3, 3), critic(failing)?.first)
    }

    @Test
    fun `autopilot says when it is paused, complete or can't steer Codex`() {
        val codex = session().copy(agentProvider = AgentProvider.codex, autopilotEnabled = true)
        fun text(session: Session, reviewing: Boolean = false) = SessionBadges.autopilot(session, reviewing)?.text
        val unavailable = words(R.string.session_autopilot_unavailable_label)
        assertEquals(unavailable, text(codex))
        assertEquals(words(R.string.session_autopilot_complete_label), text(codex.copy(autopilotComplete = true)))
        val paused = codex.copy(autopilotComplete = true, autopilotPaused = true)
        assertEquals("needs-you", SessionBadges.autopilot(paused, false)?.id)
        assertNull(text(paused, reviewing = true))
        val steerable = codex.copy(providerSessionId = "conversation", codexLaunchId = "launch")
        assertNull(text(steerable))
        assertEquals(unavailable, text(steerable.copy(codexLaunchId = "")))
        assertNull(text(codex.copy(research = true)))
        assertNull(text(codex.copy(autopilotEnabled = false)))
        assertNull(text(codex.copy(autopilotEnabled = null)))
        assertNull(text(session().copy(autopilotEnabled = true)))
    }

    @Test
    fun `the heartbeat sorts recent activity into cells`() {
        val now = 1_000_000L
        val activity =
            SessionActivitySignal(
                lastActivityTs = now,
                summary = null,
                recentTs = listOf(0, now + 1, now - 480_000, now - 479_999, now - 25_000, now),
                recentErrTs = listOf(now - 25_000, now + 1),
            )
        val cells = HerdHeartbeat.cells(activity, now)
        assertEquals(24, cells.size)
        assertEquals(1, cells[0].level)
        assertTrue(cells[22].error)
        assertTrue(cells[23].newest && !cells[23].error)
        assertEquals(3, cells.count { it.level > 0 })
        assertEquals(R.string.heartbeat_legend_error_label, HerdHeartbeat.label(cells))
        assertEquals(1, HerdHeartbeat.cells(activity, now + 480_000).count { it.level > 0 })
        for (quiet in listOf(HerdHeartbeat.cells(activity, now + 480_001), HerdHeartbeat.cells(null, now))) {
            assertTrue(quiet.all { it.level == 0 })
            assertEquals(R.string.heartbeat_legend_idle_label, HerdHeartbeat.label(quiet))
        }
    }

    @Test
    fun `at most one status badge, in the web app's order`() {
        var row = session().copy(readyToMerge = true, mergingSince = 1_000)
        var git = open.copy(mergeStateStatus = MergeStateStatus.blocked, reviewBlock = reviewBlock)
        fun status() = SessionBadges.items(row, git = git, now = 1_010).filter { it.id == "status" }.map { it.text }
        assertEquals(listOf(words(R.string.unitrow_changes_requested, "r1")), status())
        git = git.copy(reviewBlock = null)
        assertEquals(listOf(words(R.string.unitrow_merge_blocked)), status())
        git = git.copy(mergeStateStatus = null)
        assertEquals(listOf(words(R.string.status_merging)), status())
        row = row.copy(mergingSince = null)
        assertEquals(listOf(words(R.string.status_ready_to_merge)), status())
        row = row.copy(readyToMerge = false)
        assertEquals(emptyList(), status())
    }

    @Test
    fun `the status badge needs a raw idle session on a green pull request`() {
        val git = open.copy(reviewBlock = reviewBlock)
        fun status(session: Session, git: GitState, reviewing: Boolean = false) =
            SessionBadges.status(session, git, reviewing, 0)
        assertNotNull(status(session(), git))
        assertNull(status(session(), git, reviewing = true))
        for (raw in listOf(SessionStatus.running, SessionStatus.blocked))
            assertNull(status(session(status = raw), git))
        val unchecked = git.copy(checks = ChecksState.none)
        assertNull(status(session(), unchecked))
        assertNotNull(status(session(), unchecked.copy(noCi = true)))
        assertNull(status(session(), unchecked.copy(noCi = true, state = PrState.closed)))
    }
}
