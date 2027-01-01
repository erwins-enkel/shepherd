package run.shepherd.android.ui

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.queues.From
import run.shepherd.android.queues.MergedQueues
import run.shepherd.android.queues.QueueSource
import run.shepherd.android.queues.ServerQueues

/** The manual steps still owed after a merge, on all servers (`PostMergeStepsPanel.svelte`). */
fun LazyListScope.openView(sources: List<QueueSource>, repo: String?, now: Long) {
    val records = MergedQueues.owed(sources.flatMap { at -> at.queues.records.filter { at.shows(it.repoPath) }.map { From(at, it) } })
    for (at in sources) item(at.key("owed outcome")) { SourceOutcome(at, at.queues.settling) }
    rows(
        "owed",
        sources.map { it.asked(it.queues.owed) },
        records.isEmpty(),
        { repo?.let { stringResource(R.string.owed_repo_filter_empty, it) } ?: stringResource(R.string.owed_empty) },
    ) {
        item("owed note") { Line(stringResource(R.string.owed_note), Palette.Muted, small = true) }
        items(records, key = { it.source.key("owed ${it.value.sessionId}") }) { Record(it.value, it.source, now) }
    }
}

@Composable
private fun Record(record: PostMergeSteps, source: QueueSource, now: Long) = Card {
    val queues = source.queues
    val open = rememberLinkOpener()
    val enabled = queues.live && !queues.settling.busy
    Title(listOfNotNull(record.prNumber?.let { "#$it" }, record.prTitle).joinToString(" "))
    Line(
        listOf(
                HerdPartition.repoName(record.repoPath),
                record.desig,
                stringResource(R.string.owed_merged_ago, DoneRules.ago(now - record.createdAt)),
                stringResource(
                    R.string.owed_steps_count,
                    record.steps.count { it.doneAt != null }.toString(),
                    record.steps.size.toString(),
                ),
            )
            .joinToString(" · "),
        Palette.Muted,
        small = true,
    )
    source.name?.let { ServerName(it) }
    for (step in record.steps)
        CheckRow(step.doneAt != null, enabled, { queues.tick(record, step.id, it) }) { Line(step.text) }
    record.prUrl?.let { url ->
        TextButton({ open(url) }) { Text(stringResource(R.string.native_ios_upnext_pr_open_forge)) }
    }
    record.trackingIssueUrl?.let { url ->
        TextButton({ open(url) }) { Text(stringResource(R.string.owed_tracking_issue)) }
    }
    SecondTapButton(
        stringResource(R.string.owed_dismiss),
        stringResource(R.string.owed_dismiss_confirm),
        DISMISS_MS,
        enabled,
        Palette.Muted,
    ) {
        queues.dismiss(record)
    }
}

/** As in the web app. */
private const val DISMISS_MS = 4_000L
