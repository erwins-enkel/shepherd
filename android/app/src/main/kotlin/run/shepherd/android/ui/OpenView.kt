package run.shepherd.android.ui

import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import java.util.UUID
import run.shepherd.android.R
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.queues.From
import run.shepherd.android.queues.MergedQueues
import run.shepherd.android.queues.OwedRules
import run.shepherd.android.queues.OwedSession
import run.shepherd.android.queues.QueueSource
import run.shepherd.android.queues.ServerQueues

/** The manual steps still owed after a merge, on all servers (`PostMergeStepsPanel.svelte`). */
fun LazyListScope.openView(
    servers: List<QueueSource>,
    /** Those of them with the picked repository. */
    sources: List<QueueSource>,
    /** The sessions in the herd of each server. */
    live: (UUID) -> Set<String>,
    repo: String?,
    now: Long,
    onOpen: (SessionKey) -> Unit,
) {
    val records = MergedQueues.owed(sources.flatMap { at -> at.queues.records.filter { at.shows(it.repoPath) }.map { From(at, it) } })
    for (at in servers)
        if (records.none { it.source.server == at.server && it.value.sessionId == at.queues.handled })
            outcome(at, "owed", at.queues.settling)
    rows(
        "owed",
        sources.map { it.asked(it.queues.owed) },
        records.isEmpty(),
        { repo?.let { stringResource(R.string.owed_repo_filter_empty, it) } ?: stringResource(R.string.owed_empty) },
    ) {
        item("owed note") { Line(stringResource(R.string.owed_note), Palette.Muted, small = true) }
        items(records, key = { it.source.key("owed ${it.value.sessionId}") }) { (at, record) ->
            Record(record, at, OwedRules.session(record, live(at.server)), now) { onOpen(SessionKey(at.server, record.sessionId)) }
        }
    }
}

@Composable
private fun Record(record: PostMergeSteps, source: QueueSource, session: OwedSession, now: Long, onOpen: () -> Unit) = Card {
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
    if (queues.handled == record.sessionId) LaneOutcome(queues.settling)
    Ways(record, queues, session, enabled, onOpen)
    SecondTapButton(
        stringResource(R.string.owed_dismiss),
        stringResource(R.string.owed_dismiss_confirm),
        CONFIRM_MS,
        enabled,
        Palette.Muted,
    ) {
        queues.dismiss(record)
    }
}

/** What can be done about the steps, by where their session is (`OwedCardActions.svelte`). */
@Composable
private fun Ways(record: PostMergeSteps, queues: ServerQueues, session: OwedSession, enabled: Boolean, onOpen: () -> Unit) {
    when (session) {
        OwedSession.Live -> WideButton(stringResource(R.string.ctxmenu_open_session), color = Palette.Ink, onClick = onOpen)
        OwedSession.Archived -> WideButton(stringResource(R.string.owed_open_done), enabled, Palette.Ink) { queues.openDone(record) }
        OwedSession.Gone -> Unit
    }
    // It starts an agent on work that may reach production.
    if (session != OwedSession.Gone && queues.handedOff != record.sessionId)
        SecondTapButton(
            stringResource(R.string.owed_handoff),
            stringResource(R.string.owed_handoff_confirm),
            CONFIRM_MS,
            enabled,
            Palette.Amber,
        ) {
            queues.handOff(record, archived = session == OwedSession.Archived)
        }
    if (session == OwedSession.Gone || record.sessionId in queues.lost)
        WideButton(stringResource(R.string.owed_new_task), enabled, Palette.Amber) { queues.newTask(record) }
}

/** As in the web app. */
private const val CONFIRM_MS = 4_000L
