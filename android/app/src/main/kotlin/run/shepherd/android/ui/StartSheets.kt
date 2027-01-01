package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.queues.Batch
import run.shepherd.android.queues.BatchStart
import run.shepherd.android.queues.StartChoice
import run.shepherd.android.queues.StartQuestion
import run.shepherd.android.task.RunConfig

/** What can be done with the selected issues (`UpNextBatchBar.svelte`). */
@Composable
fun BatchBar(start: BatchStart, batch: Batch) {
    val count = batch.values.sumOf { it.size }
    if (count == 0) return
    val free = BatchStart.free(batch)
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp)) {
        HorizontalDivider(color = Palette.Line)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically) {
            Text(
                stringResource(R.string.upnext_selected_count, count.toString()),
                Modifier.padding(horizontal = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
                color = Palette.Bright,
            )
            TextButton({ batch.keys.forEach { it.deselect() } }) { Text(stringResource(R.string.upnext_clear_selection), color = Palette.Muted) }
            TextButton({ start.request(batch, queue = true) }, enabled = free) { Text(stringResource(R.string.upnext_queue_selected, count.toString())) }
            TextButton({ start.request(batch, ask = true) }, enabled = free && BatchStart.asks(batch)) { Text(stringResource(R.string.upnext_start_ellipsis)) }
            TextButton({ start.request(batch) }, enabled = free) {
                Text(stringResource(R.string.upnext_batch_start_issues, count.toString()), color = if (free) Palette.Green else Color.Unspecified)
            }
        }
    }
}

/** What [start] asks before it sends anything. */
@Composable
fun StartSheets(start: BatchStart) {
    start.confirming?.let { pending ->
        Confirmation(
            stringResource(R.string.upnext_confirm, pending.count.toString()),
            "",
            stringResource(R.string.upnext_confirm_yes),
            Palette.Green,
            onClose = start::dismiss,
        ) {
            start.confirm(pending)
        }
    }
    start.question?.let { ChoiceSheet(it, start.queueing, start::choose, start::dismiss) }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChoiceSheet(question: StartQuestion, queueing: Boolean, onChoose: (StartChoice) -> Unit, onDismiss: () -> Unit) {
    var provider by rememberSaveable { mutableStateOf(question.suggested) }
    var model by rememberSaveable { mutableStateOf(DEFAULT) }
    var effort by rememberSaveable { mutableStateOf(DEFAULT) }
    ModalBottomSheet(onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Palette.Panel) {
        Column(Modifier.padding(horizontal = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            SheetTitle(stringResource(R.string.upnext_picker_title))
            Line(stringResource(R.string.android_next_default_engine), Palette.Muted, small = true)
            WideButton(stringResource(if (queueing) R.string.upnext_queue else R.string.upnext_picker_confirm), color = Palette.Green) {
                onChoose(StartChoice(provider, model.takeIf { it != DEFAULT }, effort.takeIf { it != DEFAULT }))
            }
        }
        LazyColumn(Modifier.fillMaxWidth()) {
            engine(
                provider,
                model,
                effort,
                question.mythosAvailable,
                onProvider = {
                    provider = it
                    model = fitting(it, model, question.mythosAvailable)
                    effort = effort.takeIf { at -> at in RunConfig.efforts(it, model) } ?: DEFAULT
                },
                onModel = {
                    model = it
                    effort = effort.takeIf { at -> at in RunConfig.efforts(provider, it) } ?: DEFAULT
                },
                onEffort = { effort = it },
                question.providers,
            )
        }
    }
}

private fun fitting(provider: AgentProvider, model: String, mythosAvailable: Boolean) =
    model.takeIf { RunConfig.available(it, provider, mythosAvailable) } ?: DEFAULT

private const val DEFAULT = "default"
