package run.shepherd.android.ui

import androidx.annotation.StringRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.server.AddressError
import run.shepherd.android.server.SendProblem
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServersNotice
import run.shepherd.android.server.SignInProblem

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
        is SendProblem.Refused -> withReason(problem.reason, stringResource(R.string.native_ios_chat_send_failed))
        is SendProblem.Server ->
            withReason(
                messageText(message(problem.problem)),
                stringResource(
                    if (problem.mayHaveArrived) R.string.android_chat_unconfirmed
                    else R.string.native_ios_chat_send_failed
                ),
            )
    }
}

@Composable
fun messageText(message: Message): String = stringResource(message.text, *message.arguments.toTypedArray())

@Composable
fun noticeText(notice: ServersNotice): String =
    when (notice) {
        ServersNotice.SignInExpired -> stringResource(R.string.android_signin_expired)
        ServersNotice.SignInUnreadable -> stringResource(R.string.android_signin_unreadable)
        is ServersNotice.NotRevoked ->
            stringResource(R.string.android_signout_failed, messageText(message(notice.reason)))
    }
