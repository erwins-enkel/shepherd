package run.shepherd.android.ui

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import run.shepherd.android.R
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.machines.Explanation
import run.shepherd.android.machines.MachineWords
import run.shepherd.android.machines.WaitingTasks

/** One server's tasks that wait for a machine, as in the web app's `RemoteDispatchRow.svelte`. [live]: it can be told. */
fun LazyListScope.waitingTasks(waiting: WaitingTasks, tasks: List<RemoteDispatch>, server: String?, live: Boolean, onExplain: (Explanation) -> Unit) {
    waiting.feedback?.let { item("waiting outcome") { FeedbackLine(it, { waiting.feedback = null }, Palette.Ink) } }
    items(tasks, key = { "waiting ${it.id}" }, contentType = { "waiting" }) { WaitingTask(waiting, it, server, live, onExplain) }
}

@Composable
private fun WaitingTask(waiting: WaitingTasks, task: RemoteDispatch, server: String?, live: Boolean, onExplain: (Explanation) -> Unit) {
    val color =
        when (MachineWords.tone(task)) {
            MachineWords.Tone.Resolving -> Palette.Amber
            MachineWords.Tone.Blocked -> Palette.Red
            MachineWords.Tone.Settling -> Palette.Muted
        }
    val enabled = live && task.id !in waiting.busy
    Card {
        Explained(MachineWords.explanation(task), onExplain) {
            val state = text(MachineWords.label(task))
            val about = stringResource(R.string.remote_dispatch_row_aria, task.host.name, state)
            Column(Modifier.weight(1f)) {
                Text(
                    listOfNotNull(server, task.host.name, state).joinToString(" · "),
                    Modifier.semantics { contentDescription = listOfNotNull(server, about).joinToString(": ") },
                    color = color,
                )
                MachineWords.detail(task)?.let { Text(text(it), color = Palette.Muted) }
            }
        }
        Text(task.summary, color = Palette.Ink)
        for (machine in task.alternatives.orEmpty())
            WideButton(stringResource(R.string.remote_dispatch_run_on, machine.name), enabled) { waiting.redirect(task, machine) }
        if (MachineWords.cancelable(task))
            SecondTapButton(
                stringResource(R.string.common_cancel),
                stringResource(R.string.remote_dispatch_cancel_aria, task.host.name),
                CANCEL_WINDOW_MS,
                enabled,
                Palette.Ink,
            ) {
                waiting.cancel(task)
            }
    }
}

private const val CANCEL_WINDOW_MS = 3_000L
