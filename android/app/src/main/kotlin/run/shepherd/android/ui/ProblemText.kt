package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.AnswerOutcome
import run.shepherd.android.server.MachineProblem
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerNotice
import run.shepherd.android.server.ServersNotice
import run.shepherd.android.server.SignInProblem
import run.shepherd.android.server.StartProblem
import run.shepherd.android.server.UploadProblem
import run.shepherd.android.steers.SteerSaveProblem

@StringRes
fun addressErrorText(error: AddressError): Int =
    when (error) {
        AddressError.Empty -> R.string.native_url_error_empty
        AddressError.Malformed -> R.string.native_url_error_malformed
        AddressError.Insecure -> R.string.native_url_error_insecure
    }

/** A text and what goes into its placeholders. */
data class Message(@StringRes val text: Int, val arguments: List<String> = emptyList())

fun message(problem: ServerProblem): Message =
    when (problem) {
        ServerProblem.Unreachable -> Message(R.string.native_error_offline)
        ServerProblem.NotShepherd -> Message(R.string.settings_machines_hint_not_shepherd)
        is ServerProblem.ServerFailure ->
            Message(R.string.native_error_server_failure_generic, listOf(problem.status.toString()))
    }

fun message(problem: SignInProblem): Message =
    when (problem) {
        SignInProblem.WrongPassword -> Message(R.string.login_error)
        SignInProblem.LoginRateLimited -> Message(R.string.native_login_rate_limited)
        SignInProblem.NotAPairingCode -> Message(R.string.native_pairing_invalid)
        SignInProblem.PairingExpired -> Message(R.string.android_pairing_expired)
        SignInProblem.PairingUsed -> Message(R.string.android_pairing_used)
        SignInProblem.PairingRefused -> Message(R.string.native_pairing_expired)
        SignInProblem.PairingRateLimited -> Message(R.string.native_pairing_rate_limited)
        SignInProblem.Forbidden -> Message(R.string.native_error_forbidden)
        SignInProblem.Mismatch -> Message(R.string.native_error_mismatch)
        SignInProblem.NotStored -> Message(R.string.android_error_token_storage)
        is SignInProblem.AlreadyConnected ->
            Message(R.string.android_pairing_already_connected, listOf(problem.server))
        is SignInProblem.Server -> message(problem.problem)
    }

/** Says whether the message was sent, and what to do about the draft. */
@Composable
fun problemText(problem: SendProblem): String {
    fun withReason(reason: String, outcome: String) = "$reason $outcome"
    return when (problem) {
        SendProblem.NotReached -> stringResource(R.string.android_chat_not_reached)
        SendProblem.NotSubmitted -> stringResource(R.string.android_chat_not_submitted)
        SendProblem.Unconfirmed -> stringResource(R.string.android_chat_unconfirmed)
        is SendProblem.Machine -> withReason(machineText(problem), draftText(problem))
        is SendProblem.Refused -> withReason(problem.reason, stringResource(R.string.native_ios_chat_send_failed))
        is SendProblem.Server ->
            withReason(
                messageText(message(problem.problem)),
                draftText(problem),
            )
    }
}

@Composable
private fun draftText(problem: SendProblem) =
    stringResource(if (problem.mayHaveArrived) R.string.android_chat_unconfirmed else R.string.native_ios_chat_send_failed)

@Composable
private fun machineText(problem: SendProblem.Machine): String =
    when (problem.why) {
        MachineProblem.Disconnected -> stringResource(R.string.remote_action_unreachable, problem.machine)
        MachineProblem.Timeout -> stringResource(R.string.remote_action_timeout, problem.machine)
        MachineProblem.Unauthorized -> stringResource(R.string.remote_action_unauthorized, problem.machine)
        MachineProblem.OwnerChanged -> stringResource(R.string.remote_plan_changed)
    }

/** Says whether the steer was sent. The draft has nothing to do with it. */
@Composable
fun steerProblemText(problem: SendProblem): String {
    val outcome =
        stringResource(if (problem.mayHaveArrived) R.string.android_steer_unconfirmed else R.string.native_ios_chat_steer_failed)
    return when (problem) {
        SendProblem.NotReached -> stringResource(R.string.android_steer_not_reached)
        SendProblem.NotSubmitted -> stringResource(R.string.android_chat_not_submitted)
        SendProblem.Unconfirmed -> outcome
        is SendProblem.Machine -> "${machineText(problem)} $outcome"
        is SendProblem.Refused -> "${problem.reason} $outcome"
        is SendProblem.Server -> "${messageText(message(problem.problem))} $outcome"
    }
}

@Composable
fun problemText(problem: SteerSaveProblem): String {
    val reason =
        when (problem) {
            SteerSaveProblem.Unconfirmed -> return stringResource(R.string.android_steers_unconfirmed)
            SteerSaveProblem.TooMany -> stringResource(R.string.native_ios_steers_limit)
            is SteerSaveProblem.Refused -> problem.reason
            is SteerSaveProblem.Server -> messageText(message(problem.problem))
        }
    return stringResource(R.string.native_ios_steers_save_failed, reason)
}

/** Says that nothing started, or that it isn't known, and why. */
@Composable
fun problemText(problem: StartProblem): String =
    when (problem) {
        is StartProblem.Refused -> stringResource(R.string.newtask_create_failed, problem.reason)
        is StartProblem.NotReached ->
            "${messageText(message(problem.problem))} ${stringResource(R.string.android_newtask_not_started)}"
        StartProblem.MayHaveStarted -> stringResource(R.string.android_newtask_may_have_started)
        StartProblem.Interrupted -> stringResource(R.string.android_newtask_interrupted)
        StartProblem.SignInExpired -> stringResource(R.string.android_signin_expired)
    }

@Composable
fun problemText(problem: UploadProblem, file: String): String {
    val failed = stringResource(R.string.files_upload_failed, file)
    return when (problem) {
        UploadProblem.TooLarge -> stringResource(R.string.files_upload_too_large, file)
        UploadProblem.Unreadable -> stringResource(R.string.android_newtask_file_unreadable)
        is UploadProblem.Refused -> "$failed: ${problem.reason}"
        is UploadProblem.Server -> "$failed. ${messageText(message(problem.problem))}"
    }
}

/** Why the server didn't start a task right away. */
@Composable
fun heldText(task: HeldTask): String {
    val machine = task.host?.name
    return when {
        machine != null && task.waiting == true -> stringResource(R.string.toast_task_waiting_for, machine)
        machine != null -> stringResource(R.string.toast_task_held_on, machine)
        else ->
            stringResource(
                when (task.reason) {
                    HeldReason.usage -> R.string.native_newsession_held
                    HeldReason.memory -> R.string.toast_task_held_memory
                    HeldReason.capacity -> R.string.native_held_reason_capacity
                    else -> R.string.android_newtask_held
                }
            )
    }
}

@StringRes
fun outcomeText(outcome: AnswerOutcome): Int =
    when (outcome) {
        AnswerOutcome.Delivered -> R.string.ask_result_verified
        AnswerOutcome.Mismatch -> R.string.ask_result_mismatch
        AnswerOutcome.Unverified -> R.string.ask_result_unverified
        AnswerOutcome.Stale -> R.string.ask_result_stale
        AnswerOutcome.InFlight -> R.string.ask_result_in_flight
        AnswerOutcome.Interrupted -> R.string.ask_result_interrupted
        AnswerOutcome.Invalid -> R.string.ask_result_invalid
        AnswerOutcome.SessionGone -> R.string.ask_result_gone
        AnswerOutcome.Refused -> R.string.ask_result_refused
        AnswerOutcome.TerminalUnreachable -> R.string.android_prompt_unreachable
        AnswerOutcome.Offline -> R.string.native_error_offline
        AnswerOutcome.Lost -> R.string.ask_result_unknown
    }

@Composable
fun messageText(message: Message): String = stringResource(message.text, *message.arguments.toTypedArray())

/** What happened to a server. [named] when it isn't clear which one is meant. */
@Composable
fun noticeText(notice: ServerNotice, named: Boolean): String {
    val name = notice.server?.name
    val said =
        when (val what = notice.what) {
            ServersNotice.SignInExpired -> stringResource(R.string.android_signin_expired)
            ServersNotice.SignInUnreadable -> stringResource(R.string.android_signin_unreadable)
            ServersNotice.NeverRevoked -> return stringResource(R.string.android_server_never_revoked, name.orEmpty())
            is ServersNotice.OldNotRevoked ->
                return stringResource(R.string.android_server_old_not_revoked, name.orEmpty(), messageText(message(what.reason)))
            is ServersNotice.NotRevoked ->
                return stringResource(R.string.android_server_not_revoked, name.orEmpty(), messageText(message(what.reason)))
        }
    return if (named && name != null) "$name: $said" else said
}
