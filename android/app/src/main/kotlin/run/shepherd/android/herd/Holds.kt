package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.HoldCode
import run.shepherd.android.api.models.HoldReason
import run.shepherd.android.api.models.RepoAccess
import run.shepherd.android.merge.ProgressStrip

/** Why the server says a session is parked, and whether that is for the operator to end (`ui/src/lib/hold.ts`). */
object Holds {
    /** The agent has stopped and waits for the operator. */
    val awaiting =
        setOf(
            HoldCode.haltedMinusError,
            HoldCode.autopilotMinusPaused,
            HoldCode.blockedMinusMenu,
            HoldCode.blockedMinusYesMinusNo,
            HoldCode.blockedMinusAwaitingMinusInput,
            HoldCode.blockedMinusGeneric,
            HoldCode.planMinusRework,
            HoldCode.planMinusQuestion,
            HoldCode.manualMinusSteps,
            HoldCode.automergeMinusHeld,
            HoldCode.loginMinusRequest,
            HoldCode.ghMinusPermissionMinusRequest,
            HoldCode.sharedMinusRepoMinusRequest,
            HoldCode.misroutedMinusTarget,
        )

    /** The agent waits inside a tool call, so it looks as if it worked. */
    val requests = setOf(HoldCode.loginMinusRequest, HoldCode.ghMinusPermissionMinusRequest, HoldCode.sharedMinusRepoMinusRequest)

    /** Null for a hold that isn't in [awaiting]: the list doesn't say those. */
    fun line(hold: HoldReason): Words? {
        val params = hold.params
        return when (hold.code) {
            HoldCode.haltedMinusError -> words(R.string.hold_halted_error)
            HoldCode.autopilotMinusPaused -> paused(params?.question)
            HoldCode.blockedMinusMenu -> words(R.string.hold_blocked_menu)
            HoldCode.blockedMinusYesMinusNo -> words(R.string.hold_blocked_yes_no)
            HoldCode.blockedMinusAwaitingMinusInput -> words(R.string.hold_blocked_awaiting_input)
            HoldCode.blockedMinusGeneric -> words(R.string.hold_blocked_generic)
            HoldCode.planMinusRework -> words(R.string.hold_plan_rework, params?.round ?: 0, params?.cap ?: 0)
            HoldCode.planMinusQuestion -> words(R.string.hold_plan_question)
            HoldCode.manualMinusSteps -> words(R.string.hold_manual_steps, params?.steps ?: 1)
            HoldCode.automergeMinusHeld ->
                params?.waitCode?.let(ProgressStrip::operatorReason)?.let { words(R.string.hold_automerge_held, it) }
                    ?: words(R.string.hold_automerge_held_generic)
            HoldCode.loginMinusRequest ->
                params?.host?.let { words(R.string.hold_login_request, it) } ?: words(R.string.hold_login_request_generic)
            HoldCode.ghMinusPermissionMinusRequest -> permission(params?.permission)
            HoldCode.sharedMinusRepoMinusRequest -> repository(params?.repo, params?.access)
            HoldCode.misroutedMinusTarget -> words(R.string.hold_misrouted_target, params?.target.orEmpty())
            else -> null
        }
    }

    /** What the agent asked when autopilot handed the session back. */
    fun paused(question: String?): Words =
        question?.trim()?.takeIf { it.isNotEmpty() }?.let { Words.Plain(it) } ?: words(R.string.hold_autopilot_paused)

    fun permission(name: String?): Words = words(R.string.hold_gh_permission_request, name ?: "workflows")

    fun repository(name: String?, access: RepoAccess?): Words =
        when {
            access == RepoAccess.create_issues -> words(R.string.hold_shared_repo_request_issues, name ?: "?")
            name != null -> words(R.string.hold_shared_repo_request, name)
            else -> words(R.string.hold_shared_repo_request_generic)
        }
}
