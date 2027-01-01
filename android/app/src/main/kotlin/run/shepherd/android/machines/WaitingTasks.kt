package run.shepherd.android.machines

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RemoteDispatchState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.server.WaitingServer
import run.shepherd.android.server.Written

/** What can be done about one server's tasks that wait for a machine, and how they end (`RemoteDispatches.swift`). */
class WaitingTasks(
    private val server: WaitingServer,
    /** A task that was listed and is settled now. */
    settled: Flow<RemoteDispatch?>,
    /** Reads the list again. */
    private val reread: () -> Unit,
    /** Adds a session to the list. */
    private val list: suspend (Session) -> Unit,
    private val scope: CoroutineScope,
) {
    /** Something is on its way for these. */
    var busy by mutableStateOf(emptySet<String>())
        private set

    var feedback by mutableStateOf<Feedback?>(null)

    init {
        scope.launch { settled.distinctUntilChanged().filterNotNull().collect(::say) }
    }

    private fun say(task: RemoteDispatch) {
        val (text, bad) = MachineWords.settled(task) ?: return
        feedback = Feedback(text, if (bad) Feedback.Tone.Failed else Feedback.Tone.Done)
    }

    /** Makes sure it never starts there. A machine out of reach learns of it once it answers. */
    fun cancel(task: RemoteDispatch) = run(task) {
        when (val result = server.cancel(task.id)) {
            is Written.Done ->
                if (result.value.state == RemoteDispatchState.canceling)
                    feedback = Feedback(words(R.string.toast_dispatch_cancel_pending, task.host.name), Feedback.Tone.Warning)
                else say(result.value)
            is Written.Refused ->
                if (result.code == "remote_dispatch_not_cancelable") fail(words(R.string.toast_dispatch_not_cancelable, task.host.name))
                else fail(words(R.string.toast_dispatch_cancel_failed), Words.Plain(result.reason))
            Written.Offline -> fail(words(R.string.toast_dispatch_cancel_failed), words(R.string.native_error_offline))
            Written.Lost -> feedback = Feedback(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning)
        }
    }

    /** Runs it on [machine] now. If that one doesn't fit, the task goes on waiting. */
    fun redirect(task: RemoteDispatch, machine: SessionHost) = run(task) {
        when (val result = server.redirect(task.id, machine.instanceId)) {
            is Written.Done ->
                when (val start = result.value) {
                    is CreateSessionResult.Created -> {
                        feedback = Feedback(words(R.string.toast_dispatch_started_on, machine.name), Feedback.Tone.Done)
                        if (start.session.host == null) list(start.session)
                    }
                    is CreateSessionResult.Held -> feedback = Feedback(MachineWords.held(start.task), Feedback.Tone.Warning)
                }
            is Written.Refused ->
                if (result.machine != null) fail(MachineWords.failure(result.machine, machine.name))
                else fail(words(R.string.toast_dispatch_redirect_failed), Words.Plain(result.reason))
            Written.Offline -> fail(words(R.string.toast_dispatch_redirect_failed), words(R.string.native_error_offline))
            Written.Lost -> feedback = Feedback(words(R.string.toast_dispatch_unknown), Feedback.Tone.Warning)
        }
    }

    private fun fail(vararg text: Words) {
        feedback = Feedback(text.toList().joined(" "), Feedback.Tone.Failed)
    }

    private fun run(task: RemoteDispatch, work: suspend () -> Unit) {
        if (task.id in busy) return
        busy = busy + task.id
        feedback = null
        scope.launch {
            try {
                work()
            } finally {
                busy = busy - task.id
            }
            reread()
        }
    }
}
