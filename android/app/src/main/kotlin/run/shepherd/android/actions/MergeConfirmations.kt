package run.shepherd.android.actions

import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeConfirmation
import run.shepherd.android.api.models.MergeResponsibility
import run.shepherd.android.api.models.MergeStateStatus
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.HerdClassifier
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** Whether a pull request can be merged, and what the operator confirms (`MergeConfirmationRules.swift`). */
object MergeConfirmations {
    fun payload(git: GitState) = payload(git.headSha, git.baseRefName, git.mergeGate)

    /** [gate] says whose turn it is; null when it is the operator's own. */
    fun payload(headSha: String?, baseRefName: String?, gate: MergeResponsibility?) =
        MergeConfirmation(
            headSha = headSha,
            baseRefName = baseRefName,
            handoff =
                when (gate?.handoff) {
                    PrHandoff.reviewer -> MergeConfirmation.Handoff.reviewer
                    PrHandoff.merger -> MergeConfirmation.Handoff.merger
                    // The server compares it with its own and refuses what doesn't match.
                    PrHandoff.unknown_default_open_api,
                    null -> null
                },
            handoffWho = gate?.handoffWho,
            reviewBlockBy = gate?.reviewBlockBy,
        )

    fun available(git: GitState?): Boolean {
        if (git == null || git.kind !in forges || git.state != PrState.`open` || git.number == null) return false
        if (HerdClassifier.prReadinessBlock(git) != null) return false
        // Without a usable merge state only CI is left to go by.
        val known = git.mergeStateStatus.let { it != null && it != MergeStateStatus.unknown && it != MergeStateStatus.unknown_default_open_api }
        return known || git.checks != ChecksState.failure
    }

    private val forges = setOf(ForgeKind.github, ForgeKind.gitea, ForgeKind.entire)

    /** The merge is someone else's turn. */
    fun isTakeover(git: GitState?): Boolean = git?.mergeGate?.handoff != null || git?.mergeGate?.reviewBlockBy != null

    /** Whose turn it is. */
    fun notices(git: GitState?): List<Words> = notices(git?.mergeGate)

    fun notices(gate: MergeResponsibility?): List<Words> {
        if (gate == null) return emptyList()
        val who = gate.handoffWho
        return listOfNotNull(
            when {
                gate.handoff == null -> null
                who == null -> words(R.string.mergeconfirm_handoff_other)
                gate.handoff == PrHandoff.reviewer -> words(R.string.mergeconfirm_handoff_reviewer, who)
                else -> words(R.string.mergeconfirm_handoff_merger, who)
            },
            gate.reviewBlockBy?.let { words(R.string.mergeconfirm_review_block, it) },
        )
    }
}
