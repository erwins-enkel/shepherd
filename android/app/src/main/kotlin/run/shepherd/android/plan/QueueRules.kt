package run.shepherd.android.plan

import run.shepherd.android.R
import run.shepherd.android.api.models.BuildQueue
import run.shepherd.android.api.models.BuildStep
import run.shepherd.android.api.models.BuildStepInput
import run.shepherd.android.api.models.BuildStepStatus
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** What can be done with a session's build queue (`MergeRules.swift`, `IOSBuildQueuePresentation`). */
data class QueueRules(
    val queue: BuildQueue,
    val status: SessionStatus = SessionStatus.idle,
    val planning: Boolean = false,
    /** The plan has a gate or a review of its own, which decides instead of the queue. */
    val reviewBlocked: Boolean = false,
    val reviewing: Boolean = false,
    val writable: Boolean = true,
) {
    val resolved: Int = queue.steps.count { it.status == BuildStepStatus.done || it.status == BuildStepStatus.skipped }

    /** Writing a status this app doesn't know back would change it. */
    val writes: Boolean = writable && queue.steps.none { it.status == BuildStepStatus.unknown_default_open_api }

    private val open = writable && queue.steps.isNotEmpty() && status != SessionStatus.archived && !(planning && reviewBlocked)

    val canEdit: Boolean = writable && !queue.approved && queue.steps.isNotEmpty()

    val canApprove: Boolean = open && !queue.approved

    /** Approved, and the agent never began. */
    val canStart: Boolean =
        open &&
            queue.approved &&
            resolved < queue.steps.size &&
            queue.steps.all { it.status == BuildStepStatus.pending || it.status == BuildStepStatus.skipped } &&
            status in STARTABLE

    /** The step to name while the rest is out of sight. */
    val focus: BuildStep? =
        queue.steps.firstOrNull { it.status == BuildStepStatus.active }
            ?: queue.steps.firstOrNull { it.status == BuildStepStatus.pending }

    val chip: List<Words>
        get() =
            when {
                queue.approved -> {
                    val auto = queue.approvalKind == "auto"
                    val began = queue.steps.any { it.status == BuildStepStatus.active || it.status == BuildStepStatus.done }
                    listOf(
                        words(if (auto) R.string.buildqueue_approval_auto else R.string.buildqueue_approval_operator),
                        words(
                            when {
                                resolved == queue.steps.size -> R.string.buildqueue_run_done
                                began -> R.string.buildqueue_run_running
                                else -> R.string.buildqueue_run_queued
                            }
                        ),
                    )
                }
                canApprove -> listOf(words(R.string.buildqueue_awaiting_chip))
                else -> emptyList()
            }

    /** Why the queue can't be approved here. */
    val reviewNote: Int? =
        when {
            !(planning && reviewBlocked) -> null
            reviewing -> R.string.buildqueue_plan_reviewing
            else -> R.string.buildqueue_plan_review_hint
        }

    companion object {
        private val STARTABLE = setOf(SessionStatus.idle, SessionStatus.blocked, SessionStatus.done)
        const val MAX_STEPS = 100
        private const val MAX_TITLE = 200
        private const val MAX_DETAIL = 4000

        fun of(now: PlanSituation, queue: BuildQueue) =
            QueueRules(
                queue,
                now.session.status,
                now.planning,
                reviewBlocked = now.reviewing || now.gate != null,
                now.reviewing,
                now.writable && now.queueKnown,
            )

        fun valid(title: String, detail: String): Boolean =
            title.trim().length in 1..MAX_TITLE && detail.length <= MAX_DETAIL

        /** Null when a step has a status this app can't write back. */
        fun inputs(steps: List<BuildStep>): List<BuildStepInput>? =
            steps.map { step ->
                val status =
                    when (step.status) {
                        BuildStepStatus.pending -> BuildStepInput.Status.pending
                        BuildStepStatus.active -> BuildStepInput.Status.active
                        BuildStepStatus.done -> BuildStepInput.Status.done
                        BuildStepStatus.skipped -> BuildStepInput.Status.skipped
                        BuildStepStatus.unknown_default_open_api -> return null
                    }
                BuildStepInput(step.title, step.id, step.detail, status)
            }

        fun moved(steps: List<BuildStep>, id: String, by: Int): List<BuildStep> {
            val from = steps.indexOfFirst { it.id == id }
            val to = from + by
            if (from < 0 || to !in steps.indices) return steps
            return steps.toMutableList().apply { add(to, removeAt(from)) }
        }
    }
}
