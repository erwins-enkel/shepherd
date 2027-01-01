package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.TextButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.compose.LifecycleStartEffect
import run.shepherd.android.R
import run.shepherd.android.api.models.Recap
import run.shepherd.android.api.models.Session
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.plan.PlanBlock
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.server.ServerConnection

/** The finished sessions, the last one first (`DonePanel.swift`). */
fun LazyListScope.doneView(
    queues: ServerQueues,
    repo: String?,
    paths: Set<String>,
    origin: SessionOrigin?,
    now: Long,
    onOpen: (String) -> Unit,
) {
    val sessions = DoneRules.finished(queues.finished.value, paths, origin)
    item("done outcome") { LaneOutcome(queues.restoring) }
    rows(
        "done",
        queues.finished,
        sessions.isEmpty(),
        { origin?.let { text(SessionOrigin.emptyText(it, narrowed = repo != null)) } ?: repo?.let { stringResource(R.string.herd_repo_filter_empty, it) } ?: stringResource(R.string.herd_done_empty) },
    ) {
        problem("recaps", queues.recaps)
        items(sessions, key = { "done ${it.id}" }) { Finished(it, queues.recaps.value[it.id], now) { onOpen(it.id) } }
    }
}

@Composable
private fun Finished(session: Session, recap: Recap?, now: Long, onOpen: () -> Unit) =
    Box(Modifier.clickable(onClick = onOpen)) {
        Card {
            Title(DoneRules.snippet(session, recap))
            Line(facts(session, now), Palette.Muted, small = true)
            DoneRules.verdict(recap)?.let { Line(verdictText(it), verdictColor(it), small = true) }
        }
    }

@Composable
private fun facts(session: Session, now: Long): String =
    listOf(
            session.desig,
            HerdPartition.repoName(session.repoPath),
            stringResource(R.string.done_recap_finished, DoneRules.ago(now - DoneRules.finishedAt(session))),
        )
        .joinToString(" · ")

/** What became of one finished session, and the way back for it. */
@Composable
fun RecapScreen(connection: ServerConnection, id: String, onBack: () -> Unit) {
    val queues = remember(connection) { connection.queues }
    LifecycleStartEffect(queues) {
        queues.show(HerdLens.Done)
        onStopOrDispose { queues.hide(HerdLens.Done) }
    }
    val session = queues.finished.value.firstOrNull { it.id == id }
    // It is back in the herd.
    if (session == null && queues.finished.loaded) LaunchedEffect(Unit) { onBack() }
    // The list says when a new one is there.
    LaunchedEffect(queues, id, queues.recaps.value[id]?.updatedAt) { queues.recap.read(id) }
    val now = System.currentTimeMillis()
    Page(session?.name?.ifEmpty { session.desig }.orEmpty()) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        if (session == null) {
            val problem = queues.finished.problem
            if (problem != null) Failure(problem, retry = { queues.finished.read() }) else Loading()
            return@Page
        }
        Line(facts(session, now), Palette.Muted)
        Line(stringResource(DoneRules.archiveReason(session.archiveReason)), Palette.Muted)
        Contents(queues, session)
        // Another session's outcome is shown in the list.
        if (queues.restored == id) LaneOutcome(queues.restoring)
        SecondTapButton(
            stringResource(R.string.donerecap_bringback),
            stringResource(R.string.donerecap_bringback_confirm),
            BRING_BACK_MS,
            queues.live && !queues.restoring.busy,
            Palette.Amber,
        ) {
            queues.restore(session)
        }
    }
}

@Composable
private fun Contents(queues: ServerQueues, session: Session) {
    val page = queues.recap
    val recap = page.recap
    val open = rememberLinkOpener()
    page.problem?.let { Failure(it) { page.read(session.id) } }
    val missing = DoneRules.missing(session, recap)
    when {
        recap == null && !page.loaded -> if (page.problem == null) Loading()
        missing != null -> Line(stringResource(missing), Palette.Muted)
        recap != null -> {
            RecapView(recap)
            val blocks = remember(recap) { PlanBlock.of(recap.blocks) }
            // The questions of a plan were answered long ago.
            for (block in blocks) PlanBlockView(block, open) { Line(stringResource(R.string.vblock_native_not_rendered), Palette.Muted) }
        }
    }
}

/** As in the web app. */
private const val BRING_BACK_MS = 3_000L
