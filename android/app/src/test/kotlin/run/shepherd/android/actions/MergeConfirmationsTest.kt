package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.git
import run.shepherd.android.herd.words

/** `testMergeAvailableMatchesTheWebPredicate`, and what the confirmation carries. */
class MergeConfirmationsTest {
    private val pr = git().copy(kind = ForgeKind.github, number = 12)
    private val failed = pr.copy(checks = ChecksState.failure)

    @Test
    fun `a merge is offered where the forge can do it`() {
        val available =
            listOf(
                pr,
                pr.copy(kind = ForgeKind.gitea),
                failed.copy(mergeStateStatus = MergeStateStatus.clean),
                failed.copy(mergeStateStatus = MergeStateStatus.unstable),
                pr.copy(checks = ChecksState.pending),
                pr.copy(mergeable = true, mergeStateStatus = MergeStateStatus.clean),
            )
        for (git in available) assertTrue(MergeConfirmations.available(git), "$git")
        val not =
            listOf(
                null,
                pr.copy(kind = ForgeKind.local),
                pr.copy(kind = null),
                pr.copy(state = PrState.merged),
                pr.copy(state = PrState.closed),
                pr.copy(state = PrState.none),
                pr.copy(number = null),
                pr.copy(isDraft = true),
                pr.copy(mergeable = false),
                pr.copy(mergeStateStatus = MergeStateStatus.blocked),
                pr.copy(mergeStateStatus = MergeStateStatus.behind),
                pr.copy(mergeStateStatus = MergeStateStatus.dirty),
                failed.copy(mergeStateStatus = MergeStateStatus.unknown),
                failed,
            )
        for (git in not) assertFalse(MergeConfirmations.available(git), "$git")
    }

    @Test
    fun `it confirms what the server reported and says whose turn it is`() {
        val foreign = pr.copy(headSha = "h", baseRefName = "main", mergeGate = MergeResponsibility(PrHandoff.reviewer, "alex", "sam"))
        assertEquals(
            MergeConfirmation("h", "main", MergeConfirmation.Handoff.reviewer, "alex", "sam"),
            MergeConfirmations.payload(foreign),
        )
        assertTrue(MergeConfirmations.isTakeover(foreign))
        assertEquals(
            listOf(words(R.string.mergeconfirm_handoff_reviewer, "alex"), words(R.string.mergeconfirm_review_block, "sam")),
            MergeConfirmations.notices(foreign),
        )
        assertFalse(MergeConfirmations.isTakeover(pr))
        assertEquals(emptyList(), MergeConfirmations.notices(pr))
        val unnamed = pr.copy(mergeGate = MergeResponsibility(PrHandoff.merger))
        assertEquals(listOf(words(R.string.mergeconfirm_handoff_other)), MergeConfirmations.notices(unnamed))
    }
}
