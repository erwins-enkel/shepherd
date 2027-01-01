package run.shepherd.android.machines

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.HeldTask
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.client.CreateSessionResult
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.WaitingServer
import run.shepherd.android.server.Written

/** The cancel and redirect cases of `RemoteDispatchesTests.swift`. */
@OptIn(ExperimentalCoroutinesApi::class)
class WaitingTasksTest {
    private var onCancel: suspend () -> Written<RemoteDispatch> = { error("not asked") }
    private var onRedirect: suspend () -> Written<CreateSessionResult> = { error("not asked") }
    private val sent = mutableListOf<String>()
    private val listed = mutableListOf<String>()
    private var reads = 0
    private val settled = MutableStateFlow<RemoteDispatch?>(null)

    private val server =
        object : WaitingServer {
            override suspend fun cancel(task: String) = onCancel().also { sent += "cancel $task" }

            override suspend fun redirect(task: String, machine: String) = onRedirect().also { sent += "redirect $task $machine" }
        }

    private fun TestScope.tasks() = WaitingTasks(server, settled, { reads++ }, { listed += it.id }, backgroundScope).also { runCurrent() }

    private fun done(id: Int, vararg arguments: Any) = Feedback(words(id, *arguments), Feedback.Tone.Done)

    private fun failed(vararg words: Words) = Feedback(words.toList().joined(" "), Feedback.Tone.Failed)

    @Test
    fun `a settled task says how it ended`() = runTest {
        val tasks = tasks()
        assertNull(tasks.feedback)
        settled.value = dispatch(state = "started", readiness = null)
        runCurrent()
        assertEquals(done(R.string.toast_dispatch_started_on, "MacBook"), tasks.feedback)
        settled.value = dispatch("d2", "rejected", null, extra = ""","reason":"no Xcode"""")
        runCurrent()
        assertEquals(failed(words(R.string.toast_dispatch_declined_on, "MacBook", "no Xcode")), tasks.feedback)
        settled.value = dispatch("d3", "rejected", null, extra = ""","code":"remote_clone_failed","reason":"clonerepo_failed_auth"""")
        runCurrent()
        assertEquals(failed(words(R.string.toast_dispatch_clone_failed_on, "MacBook", words(R.string.clonerepo_failed_auth))), tasks.feedback)
        tasks.feedback = null
        settled.value = dispatch("d4", "redirected", null)
        runCurrent()
        assertNull(tasks.feedback, "its session shows up instead")
    }

    @Test
    fun `a cancel says what came of it`() = runTest {
        val tasks = tasks()
        suspend fun cancel(answer: Written<RemoteDispatch>): Feedback? {
            onCancel = { answer }
            tasks.cancel(dispatch())
            runCurrent()
            return tasks.feedback
        }
        assertEquals(done(R.string.toast_dispatch_canceled_on, "MacBook"), cancel(Written.Done(dispatch(state = "canceled", readiness = null))))
        assertEquals(
            Feedback(words(R.string.toast_dispatch_cancel_pending, "MacBook"), Feedback.Tone.Warning),
            cancel(Written.Done(dispatch(state = "canceling", readiness = null))),
        )
        assertEquals(
            failed(words(R.string.toast_dispatch_not_cancelable, "MacBook")),
            cancel(Written.Refused("remote_dispatch_not_cancelable", "too late")),
        )
        assertEquals(failed(words(R.string.toast_dispatch_cancel_failed), Words.Plain("not found")), cancel(Written.Refused(null, "not found")))
        assertEquals(Feedback.Tone.Failed, cancel(Written.Offline)?.tone)
        assertEquals(Feedback.Tone.Warning, cancel(Written.Lost)?.tone, "it may be canceled")
        assertEquals(6, reads)
    }

    @Test
    fun `a redirect says what came of it, and a machine that doesn't fit says why`() = runTest {
        val tasks = tasks()
        suspend fun redirect(answer: Written<CreateSessionResult>): Feedback? {
            onRedirect = { answer }
            tasks.redirect(dispatch(), linux)
            runCurrent()
            return tasks.feedback
        }
        assertEquals(done(R.string.toast_dispatch_started_on, "moes-tavern"), redirect(Written.Done(CreateSessionResult.Created(session("new")))))
        assertEquals(listOf("redirect d1 linux") to listOf("new"), sent to listed)
        redirect(Written.Done(CreateSessionResult.Created(session("far").copy(host = mac))))
        assertEquals(listOf("new"), listed, "the machine reports its own")
        val held = HeldTask(held = true, id = "h", count = 1, host = linux)
        assertEquals(words(R.string.toast_task_held_on, "moes-tavern"), redirect(Written.Done(CreateSessionResult.Held(held)))?.text)
        val lacking = MachineRefusal("missing_capabilities", "no", "moes-tavern", missing = listOf(MachineRefusal.Missing("xcode", "not_installed")))
        assertEquals(failed(MachineWords.refusal(lacking)), redirect(Written.Refused(lacking.code, "no", lacking)))
        assertEquals(
            failed(words(R.string.toast_dispatch_redirect_failed), Words.Plain("started")),
            redirect(Written.Refused("remote_dispatch_not_redirectable", "started")),
        )
        assertEquals(Feedback(words(R.string.toast_dispatch_unknown), Feedback.Tone.Warning), redirect(Written.Lost))
    }

    @Test
    fun `one thing at a time happens to a task`() = runTest {
        val answer = CompletableDeferred<Written<RemoteDispatch>>()
        onCancel = { answer.await() }
        val tasks = tasks()
        tasks.cancel(dispatch())
        runCurrent()
        tasks.cancel(dispatch())
        tasks.redirect(dispatch(), linux)
        runCurrent()
        assertEquals(setOf("d1"), tasks.busy)
        answer.complete(Written.Done(dispatch(state = "canceled", readiness = null)))
        runCurrent()
        assertTrue(tasks.busy.isEmpty())
        assertEquals(listOf("cancel d1"), sent)
    }
}
