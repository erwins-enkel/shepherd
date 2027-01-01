package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.HerdrRuntimeStatus
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.chat.ChatMarkdown
import run.shepherd.android.herd.HerdData
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.updates.RunnerAction
import run.shepherd.android.updates.RunnerProgress
import run.shepherd.android.updates.RunnerUpdates
import run.shepherd.android.updates.ServerUpdate
import run.shepherd.android.updates.ServerUpdate.Mode

private enum class Updating { Server, Herdr, Codex }

/** Which updates there are for the server and the programs its agents run in, each with its way in. */
@Composable
fun UpdatesSection(connection: ServerConnection) {
    val update = connection.update
    val runners = connection.runners
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    var open by rememberSaveable { mutableStateOf<Updating?>(null) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Title(stringResource(R.string.android_updates_title))
        val status = update.status
        when {
            update.updating -> StatusLine(stringResource(R.string.native_local_update_updating), Palette.Amber)
            update.statusFailed -> Line(stringResource(R.string.native_local_update_check_failed), Palette.Amber)
            status == null -> Line(stringResource(R.string.native_runner_loading), Palette.Muted)
            status.behind == 0L -> Line(stringResource(R.string.native_local_update_current), Palette.Muted)
            else -> Commits(update)
        }
        if (update.behind > 0 || update.busy || update.mode == Mode.Failed)
            WideButton(stringResource(R.string.native_server_update_action)) { open = Updating.Server }
        if (runners.showsHerdr)
            WideButton(runnerLabel(HERDR, runners.herdr?.current, runners.herdr?.latest, runners.herdr?.updateAvailable == true)) {
                open = Updating.Herdr
            }
        if (runners.showsCodex)
            WideButton(runnerLabel(CODEX, runners.codex?.current, runners.codex?.latest, runners.codex?.updateAvailable == true)) {
                open = Updating.Codex
            }
        for ((name, problem) in listOf(HERDR to runners.herdrProblem, CODEX to runners.codexProblem))
            if (problem != null) Line("$name: ${messageText(message(problem))}", Palette.Amber, small = true)
    }
    when (open) {
        Updating.Server -> Sheet({ open = null }) { ServerUpdateView(update, connection.profile.name, feed.live) }
        Updating.Herdr -> Sheet({ open = null }) { HerdrView(runners, connection.profile.name, feed.herd) }
        Updating.Codex -> Sheet({ open = null }) { CodexView(runners, connection.profile.name) }
        null -> {}
    }
}

/** Closing it stops nothing. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Sheet(onDismiss: () -> Unit, content: @Composable () -> Unit) =
    ModalBottomSheet(onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Palette.Panel) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            content()
        }
    }

@Composable
private fun runnerLabel(name: String, current: String?, latest: String?, available: Boolean): String =
    if (available) stringResource(R.string.native_runner_indicator, name, known(current), known(latest))
    else stringResource(R.string.native_runner_attention, name)

@Composable private fun known(version: String?): String = version ?: stringResource(R.string.android_unknown)

@Composable
private fun Commits(update: ServerUpdate) {
    val status = update.status ?: return
    Line(stringResource(R.string.native_local_update_summary, status.behind.toString(), known(status.current), known(status.latest)))
}

@Composable
private fun ServerUpdateView(update: ServerUpdate, server: String, live: Boolean) {
    LaunchedEffect(update) { update.open() }
    var confirming by remember { mutableStateOf(false) }
    Title(stringResource(R.string.native_server_update_title, server))
    val mode = update.mode
    if (mode != Mode.Done) {
        Commits(update)
        for (commit in update.status?.commits.orEmpty()) Line("${commit.sha.take(SHA)} ${commit.subject}", small = true)
    }
    update.error?.let { StatusLine(text(it), Palette.Red) }
    val dirty = update.dirty
    when (mode) {
        Mode.Loading -> Loading()
        Mode.Progress -> {
            StatusLine(stringResource(R.string.native_local_update_updating), Palette.Amber)
            Line(stringResource(R.string.native_server_update_body), Palette.Muted, small = true)
            update.lastLine?.let { Log(it) }
        }
        Mode.Done -> StatusLine(stringResource(R.string.android_update_done), Palette.Green)
        Mode.Clean,
        Mode.NowClean -> {
            if (mode == Mode.NowClean) Line(stringResource(R.string.updatemodal_now_clean))
            Line(stringResource(R.string.native_server_update_body), Palette.Muted, small = true)
            WideButton(stringResource(R.string.native_local_update_apply), live) { update.run() }
        }
        Mode.Dirty,
        Mode.TooLarge -> {
            StatusLine(stringResource(R.string.updatemodal_dirty_title), Palette.Amber)
            if (update.stale) Line(stringResource(R.string.updatemodal_dirty_stale), Palette.Amber)
            Line(stringResource(if (mode == Mode.Dirty) R.string.updatemodal_dirty_body else R.string.updatemodal_dirty_too_large))
            if (dirty != null) {
                Log(dirty.dirtyFiles.joinToString("\n"))
                val more = dirty.dirtyCount - dirty.dirtyFiles.size
                if (more > 0) Line(stringResource(R.string.updatemodal_dirty_files_more, more.toString()), Palette.Muted, small = true)
            }
            if (mode == Mode.Dirty)
                WideButton(stringResource(R.string.updatemodal_discard_and_update), live, Palette.Red) { confirming = true }
        }
        Mode.Failed -> {
            val exit = update.deploy?.exitCode
            StatusLine(
                when {
                    update.gone -> stringResource(R.string.android_update_gone)
                    exit != null -> stringResource(R.string.native_local_update_failed, exit.toString())
                    else -> stringResource(R.string.updatemodal_update_failed)
                },
                Palette.Red,
            )
            update.deploy?.log?.takeIf { it.isNotBlank() }?.let { Log(it) }
            WideButton(stringResource(R.string.updatemodal_retry), live) { update.run() }
        }
    }
    val sig = dirty?.sig
    if (confirming && mode == Mode.Dirty && sig != null)
        Confirmation(
            stringResource(R.string.updatemodal_discard_and_update),
            stringResource(R.string.updatemodal_discard_confirm, dirty.dirtyCount.toString()),
            stringResource(R.string.updatemodal_discard_confirm_yes),
            { confirming = false },
        ) {
            update.discard(sig)
        }
}

@Composable
private fun HerdrView(runners: RunnerUpdates, server: String, herd: HerdData) {
    val status = runners.herdr
    Title(HERDR)
    Line(stringResource(R.string.native_runner_server, server), Palette.Muted, small = true)
    val runtime = status?.runtime
    when {
        status == null -> Line(stringResource(R.string.native_runner_loading), Palette.Muted)
        status.updateAvailable -> Line(stringResource(R.string.herdrupdate_versions, known(status.current), known(status.latest)))
        else -> Line(known(status.current))
    }
    if (status?.currentUnsupported == true) Line(stringResource(R.string.native_runner_current_unsupported), Palette.Amber)
    else if (status?.latestUnsupported == true) Line(stringResource(R.string.native_runner_unsupported), Palette.Amber)
    if (status?.sandboxIdleRegressed == true) Line(stringResource(R.string.native_runner_sandbox_advisory), Palette.Muted, small = true)
    if (runtime != null && runtime.state != "ready")
        Line(
            stringResource(R.string.native_runner_runtime, known(runtime.installedVersion), known(runtime.serverVersion), stateText(runtime)),
            Palette.Amber,
        )
    Progress(runners.herdrProgress)
    // Only these are known to be at work. Mirrored sessions run on another machine.
    val running = herd.sessions.filter { herd.shown(it) == SessionStatus.running || herd.shown(it) == SessionStatus.blocked }
    val warning =
        listOfNotNull(
                stringResource(R.string.native_runner_confirm_body, server),
                stringResource(R.string.herdrupdate_repair_warning),
                if (running.isEmpty()) null else stringResource(R.string.herdrupdate_warning, running.size.toString()),
            )
            .joinToString("\n\n")
    for (action in runners.herdrActions)
        Act(runners, action, warning) {
            when (action) {
                RunnerAction.DowngradeHerdr -> stringResource(R.string.native_runner_downgrade, known(status?.downgradeTarget))
                RunnerAction.DowngradeSandbox -> stringResource(R.string.native_runner_sandbox, known(status?.sandboxDowngradeTarget))
                is RunnerAction.RestartHerdr -> stringResource(R.string.native_runner_restart)
                else -> stringResource(R.string.native_runner_update)
            }
        }
    if (running.isNotEmpty() && runners.herdrActions.isNotEmpty()) {
        Line(stringResource(R.string.native_runner_tasks), Palette.Muted, small = true)
        for (session in running) Line("${session.desig} ${session.name}", small = true)
    }
    End(runners, status?.notes)
}

@Composable
private fun stateText(runtime: HerdrRuntimeStatus): String =
    stringResource(
        when (runtime.state) {
            "restart_required" -> R.string.native_runner_runtime_restart
            "offline" -> R.string.native_runner_runtime_offline
            else -> R.string.native_runner_runtime_unknown
        }
    )

@Composable
private fun CodexView(runners: RunnerUpdates, server: String) {
    val status = runners.codex
    Title(CODEX)
    Line(stringResource(R.string.native_runner_server, server), Palette.Muted, small = true)
    if (status == null) Line(stringResource(R.string.native_runner_loading), Palette.Muted)
    else if (status.updateAvailable) Line(stringResource(R.string.codexupdate_versions, known(status.current), known(status.latest)))
    else Line(known(status.current))
    Progress(runners.codexProgress)
    if (status?.updateAvailable == true)
        Act(runners, RunnerAction.UpdateCodex, stringResource(R.string.codexupdate_instructions)) { stringResource(R.string.native_runner_update) }
    End(runners, status?.notes)
}

@Composable
private fun Act(runners: RunnerUpdates, action: RunnerAction, consequence: String, label: @Composable () -> String) {
    var confirming by remember(action) { mutableStateOf(false) }
    WideButton(label(), runners.canRun(action)) { confirming = true }
    if (confirming)
        Confirmation(
            stringResource(R.string.native_runner_confirm),
            consequence,
            stringResource(R.string.native_runner_proceed),
            { confirming = false },
        ) {
            runners.run(action)
        }
}

@Composable
private fun Progress(progress: RunnerProgress) {
    if (progress.busy) StatusLine(stringResource(R.string.native_runner_busy), Palette.Amber)
    if (progress.uncertain) StatusLine(stringResource(R.string.native_runner_uncertain), Palette.Amber)
    if (progress.succeeded == true) StatusLine(stringResource(R.string.native_runner_success), Palette.Green)
    if (progress.succeeded == false && progress.error == null) StatusLine(stringResource(R.string.native_runner_failure), Palette.Red)
    progress.error?.let { StatusLine(text(it), Palette.Red) }
    progress.binary?.let { Line(stringResource(R.string.native_runner_path, it), small = true) }
    if (progress.log.isNotEmpty()) Log(progress.log.joinToString("\n"))
}

@Composable
private fun End(runners: RunnerUpdates, notes: String?) {
    WideButton(stringResource(R.string.native_runner_refresh), color = Palette.Muted) { runners.refresh() }
    if (notes.isNullOrBlank()) return
    Title(stringResource(R.string.native_runner_notes))
    val open = rememberLinkOpener()
    MarkdownView(remember(notes) { ChatMarkdown.blocks(notes) }, onOpen = open)
}

/** What a program wrote, newest at the bottom and in view. */
@Composable
private fun Log(text: String) {
    val scroll = rememberScrollState()
    LaunchedEffect(text, scroll.maxValue) { scroll.scrollTo(scroll.maxValue) }
    SelectionContainer(Modifier.heightIn(max = 220.dp).verticalScroll(scroll)) {
        Text(text, color = Palette.Muted, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
    }
}

private const val HERDR = "herdr"
private const val CODEX = "Codex"
private const val SHA = 7
