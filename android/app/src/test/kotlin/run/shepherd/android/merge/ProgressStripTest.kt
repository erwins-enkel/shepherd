package run.shepherd.android.merge

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.AutoMergeStatus
import run.shepherd.android.api.models.AutoMergeWait
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeWaitCode
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.ReviewDecision
import run.shepherd.android.api.models.ReviewVerdict
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.git
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.verdict
import run.shepherd.android.herd.words
import run.shepherd.android.merge.ProgressStrip.AutoMerge
import run.shepherd.android.merge.ProgressStrip.Ci
import run.shepherd.android.merge.ProgressStrip.Review

/** The progress strip cases of `MergeRowRulesTests.swift`. */
class ProgressStripTest {
    private val pending = git(checks = ChecksState.pending).copy(number = 7)
    private val held = MergeWaitCode.checks_pending

    private fun strip(
        git: GitState? = null,
        critic: Boolean = false,
        plan: Boolean = false,
        verdict: ReviewVerdict? = null,
        autoAddress: Boolean = false,
        pulse: Boolean = false,
        wait: MergeWaitCode? = null,
        handedBack: Boolean = false,
    ) = ProgressStrip.of(git, critic, plan, verdict, autoAddress, pulse, wait, handedBack)

    @Test
    fun `a review comes first, then the pulse, CI and the merge`() {
        assertEquals(Review(watch = false), strip(pending, critic = true, autoAddress = true, pulse = true, wait = held))
        assertEquals(Review(watch = false), strip(pending, plan = true, wait = held))
        assertNull(strip(pending, pulse = true, wait = held))
        assertEquals(Ci(7), strip(pending, wait = held))
        assertEquals(AutoMerge(held, yours = false), strip(git(), wait = held))
        assertNull(strip(git()))
        assertNull(strip(git(PrState.merged, ChecksState.pending)))
    }

    @Test
    fun `a review whose result doesn't reach the agent is only watched`() {
        assertEquals(Review(watch = true), strip(critic = true))
        assertEquals(Review(watch = false), strip(critic = true, autoAddress = true))
        val spent = verdict(ReviewDecision.changes_requested).let { it.copy(addressRound = it.addressCap) }
        assertEquals(Review(watch = true), strip(critic = true, autoAddress = true, verdict = spent))
    }

    @Test
    fun `it says whose turn a held merge is`() {
        assertEquals(AutoMerge(MergeWaitCode.rebase_cap, yours = true), strip(wait = MergeWaitCode.rebase_cap))
        assertEquals(AutoMerge(MergeWaitCode.protected_paths, yours = true), strip(wait = MergeWaitCode.protected_paths))
        assertEquals(AutoMerge(MergeWaitCode.changes_requested, yours = true), strip(wait = MergeWaitCode.changes_requested))
        assertEquals(AutoMerge(MergeWaitCode.changes_requested, yours = false), strip(wait = MergeWaitCode.changes_requested, autoAddress = true))
        assertEquals(AutoMerge(MergeWaitCode.behind, yours = true), strip(wait = MergeWaitCode.behind, handedBack = true))
    }

    @Test
    fun `what the merge card names isn't said twice`() {
        val open = git().copy(number = 7)
        for (code in listOf(MergeWaitCode.code_review_pending, MergeWaitCode.code_review_failed, MergeWaitCode.steward_watching, MergeWaitCode.steward_behind)) {
            assertNull(strip(open, wait = code), "$code")
            assertTrue(strip(wait = code) is AutoMerge, "$code without a card")
            assertEquals(AutoMerge(code, yours = true), strip(open, wait = code, handedBack = true), "the strip says something else")
            assertEquals(Ci(7), strip(pending, wait = code), "CI goes first")
        }
    }

    @Test
    fun `the wait is that of the session`() {
        val status =
            ShepherdJson.decodeFromString<AutoMergeStatus>(
                    """{"repoPath":"/r","enabled":true,"state":"idle","sessionId":null,"reason":null,"detail":null,"prNumber":null,"readyCount":0}"""
                )
                .copy(waiting = listOf(AutoMergeWait("b", MergeWaitCode.queued)))
        assertNull(ProgressStrip.waitOf("a", listOf(status)))
        assertEquals(MergeWaitCode.queued, ProgressStrip.waitOf("b", listOf(status)))
    }

    @Test
    fun `the texts are those of the web app`() {
        fun joined(vararg parts: Words) = parts.toList().joined(" — ")
        val shepherd = words(R.string.automergebanner_shepherd_lead)
        assertEquals(words(R.string.reviewbanner_watch), Review(true).text(null, false))
        assertEquals(listOf(words(R.string.cibanner_running_bare), words(R.string.cibanner_pr, 7)).joined(" · "), Ci(7).text(null, false))
        assertEquals(joined(shepherd, words(R.string.automergebanner_queued)), AutoMerge(MergeWaitCode.queued, false).text(null, false))
        assertEquals(
            joined(shepherd, words(R.string.automergebanner_critic_pending, "abcdef1")),
            AutoMerge(MergeWaitCode.critic_pending, false).text("abcdef123", false),
        )
        assertEquals(
            joined(words(R.string.automergebanner_operator_lead), words(R.string.automergebanner_handed_back)),
            AutoMerge(MergeWaitCode.behind, true).text(null, true),
        )
        for (code in MergeWaitCode.entries) {
            val known = code != MergeWaitCode.unknown_default_open_api
            assertTrue((AutoMerge(code, false).text("abc", false) is Words.Joined) == known, "$code")
        }
    }
}
