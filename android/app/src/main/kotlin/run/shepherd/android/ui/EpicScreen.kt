package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.api.models.Session
import run.shepherd.android.epics.EpicAutoFix
import run.shepherd.android.epics.EpicControl
import run.shepherd.android.epics.EpicDigest
import run.shepherd.android.epics.EpicEntry
import run.shepherd.android.epics.EpicHalt
import run.shepherd.android.epics.EpicHold
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.EpicRules
import run.shepherd.android.epics.EpicSettings
import run.shepherd.android.epics.EpicText
import run.shepherd.android.epics.disconnected
import run.shepherd.android.epics.epic
import run.shepherd.android.epics.hold
import run.shepherd.android.epics.isInFlight
import run.shepherd.android.epics.isMerged
import run.shepherd.android.epics.isReady
import run.shepherd.android.epics.remoteEpic
import run.shepherd.android.epics.repoName
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerConnection

/** One epic: how it runs, what is in work and what comes next (`IOSEpicSheet.swift`). [onCompose] opens New Task. */
@Composable
fun EpicScreen(connection: ServerConnection, key: EpicKey, onBack: () -> Unit, onOpenSession: (String) -> Unit, onCompose: () -> Unit) {
    val epics = remember(connection) { connection.epics }
    val control = remember(epics, key) { epics.control(key) }
    LifecycleStartEffect(epics, key) {
        epics.directory.open(key)
        onStopOrDispose { epics.directory.close(key) }
    }
    val entries by epics.directory.entries.collectAsStateWithLifecycle()
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val drain = feed.herd.drain?.get(key.repo)
    LaunchedEffect(control, drain?.reason, drain?.detail, feed.live) { if (feed.live) control.readBlockers() }
    OnLeave(control, control::cancelTakeover)
    val entry = entries[key]
    val digest = remember(entry?.epic) { entry?.epic?.let(::EpicDigest) }
    var child by rememberSaveable { mutableStateOf<Long?>(null) }
    var settings by rememberSaveable { mutableStateOf(false) }
    val identity by connection.identity.state.collectAsStateWithLifecycle()
    val sessionOf = { step: EpicChild -> EpicRules.session(step, key.repo, feed, identity?.instance, host = null) }
    val propose = taskProposal(connection) {
        child = null
        onCompose()
    }
    Page(stringResource(R.string.integrated_epics_identity, key.parent.toString())) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        ConnectionLine(connection.profile.name, freshness(feed))
        if (digest == null) {
            val problem = entry?.problem
            if (problem != null) Failure(problem, retry = { epics.directory.read(key) }) else Loading()
            return@Page
        }
        if (entry?.problem != null) {
            Notice(stringResource(R.string.native_ios_epic_load_failed))
            TextButton({ epics.directory.read(key) }) { Text(stringResource(R.string.common_retry)) }
        }
        Progress(digest, HerdPartition.repoName(key.repo))
        RunCard(control, digest, entry, feed, { settings = true }, onOpenSession)
        AllSteps(digest, sessionOf, onOpenSession) { child = it }
    }
    // Also before the epic is there: the list beside it leaves the question to this screen.
    control.takeover?.let { TakeoverQuestion(key.parent, it, control) }
    if (digest == null) return
    digest.epic.children.firstOrNull { it.number == child }?.let { step ->
        ChildSheet(digest, step, sessionOf(step), feed.live, { child = null }, onOpenSession, propose)
    }
    if (settings) EpicSettingsSheet(connection, control, digest.epic, feed.live) { settings = false }
}

/**
 * An epic that the machine [host] leads. [connection] only passes on what it says, so here it can be followed, and its
 * sessions opened, but not controlled.
 */
@Composable
fun RemoteEpicScreen(connection: ServerConnection, host: String, key: EpicKey, onBack: () -> Unit, onOpenSession: (String) -> Unit) {
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    val identity by connection.identity.state.collectAsStateWithLifecycle()
    val remote = feed.remoteEpic(host, key)
    // Still said when the epic is gone.
    var machine by rememberSaveable { mutableStateOf(host.take(8)) }
    if (remote != null) SideEffect { machine = remote.host.name }
    var child by rememberSaveable { mutableStateOf<Long?>(null) }
    val digest = remember(remote) { remote?.let { EpicDigest(it.epic) } }
    val sessionOf = { step: EpicChild -> EpicRules.session(step, key.repo, feed, identity?.instance, host) }
    Page(stringResource(R.string.integrated_epics_identity, key.parent.toString())) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        ConnectionLine(connection.profile.name, freshness(feed))
        if (remote == null || digest == null) {
            val problem = feed.problem
            when {
                // Without a current list nobody knows whether it is gone.
                feed.live && feed.incomplete -> Notice(stringResource(R.string.android_details_missing))
                feed.live -> StatusLine(stringResource(R.string.android_remote_epic_gone, machine), Palette.Muted)
                problem != null -> Failure(problem, retry = connection.feed::refresh.takeUnless { feed.refreshing })
                else -> Loading()
            }
            return@Page
        }
        Progress(digest, remote.repoName)
        RemoteRun(remote, digest, { id -> feed.session(id)?.host?.instanceId == host }, onOpenSession)
        AllSteps(digest, sessionOf, onOpenSession) { child = it }
    }
    if (digest == null) return
    digest.epic.children.firstOrNull { it.number == child }?.let { step ->
        ChildSheet(digest, step, sessionOf(step), feed.live, { child = null }, onOpenSession, onStart = null)
    }
}

/** How a machine's epic runs, as far as that can be seen from here. */
@Composable
private fun RemoteRun(remote: RemoteEpic, digest: EpicDigest, listed: (session: String) -> Boolean, onOpenSession: (String) -> Unit) = Card {
    val hold = remote.hold(listed)
    val halt = EpicHalt.of(remote.drain, remote.parentIssueNumber)
    RunTitle(digest.epic, held = halt != null || hold?.tone == EpicHold.Tone.Halt)
    Line(stringResource(R.string.android_remote_epic_run, remote.host.name), small = true)
    if (remote.disconnected)
        StatusLine(stringResource(R.string.remote_disconnected_line, asOf(LocalContext.current, remote.connection.since)), Palette.Red)
    hold?.let { HoldCard(it, true, false, false, {}, onOpenSession) }
    EpicAutoFix.short(halt, null)?.let { Line(text(it), Palette.Red, small = true) }
    RunTimes(digest.epic)
    Line("${stringResource(R.string.native_ios_epic_agent)}: ${agentText(EpicSettings(digest.epic.run))}", Palette.Muted, small = true)
}

/** The epic's steps by where they stand. One that is being worked on opens its session, any other [onChild]. */
@Composable
private fun AllSteps(digest: EpicDigest, sessionOf: (EpicChild) -> Session?, onOpenSession: (String) -> Unit, onChild: (Long) -> Unit) {
    val parent = digest.epic.parentIssueNumber
    val steps = digest.flow.stages.flatMap { it.children }
    val open = { step: EpicChild ->
        val session = sessionOf(step).takeIf { step.isInFlight }
        if (session != null) onOpenSession(session.id) else onChild(step.number)
    }
    Steps(R.string.native_ios_epic_now, steps.filter { it.isInFlight }, parent, sessionOf, open)
    Steps(R.string.native_ios_epic_next, steps.filter { it.isReady }, parent, sessionOf, open)
    Steps(R.string.native_ios_epic_waiting, steps.filter(::waits), parent, sessionOf, open)
    Steps(R.string.native_ios_epic_done, steps.filter { it.isMerged }, parent, sessionOf, open)
    val link = rememberLinkOpener()
    EpicRules.parentUrl(digest.epic)?.let { url ->
        WideButton(stringResource(R.string.native_ios_epic_parent_link, parent.toString()), color = Palette.Muted) { link(url) }
    }
}

private fun waits(child: EpicChild) = !child.isMerged && !child.isReady && !child.isInFlight

@Composable
private fun Progress(digest: EpicDigest, repo: String) =
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Line(repo, Palette.Muted, small = true)
        Title(EpicText.title(digest.epic.parentTitle))
        Meter(digest.meter)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Label("${digest.merged} ${stringResource(R.string.epicflow_legend_merged)}")
            Label(stringResource(R.string.native_ios_epic_in_flight, digest.inFlight.toString()))
            Label("${digest.epic.children.count { it.isReady }} ${stringResource(R.string.epicflow_legend_ready)}")
            Label("${digest.epic.children.count(::waits)} ${stringResource(R.string.epicflow_legend_waiting)}")
        }
    }

@Composable
private fun RunCard(
    control: EpicControl,
    digest: EpicDigest,
    entry: EpicEntry?,
    feed: FeedState,
    onSettings: () -> Unit,
    onOpenSession: (String) -> Unit,
) = Card {
    val epic = digest.epic
    val enabled = feed.live && !control.busy
    val drain = feed.herd.drain?.get(control.key.repo)
    val hold = EpicHold.of(drain, control.key.parent)
    val halt = EpicHalt.of(drain, control.key.parent)
    val held = halt != null || hold?.tone == EpicHold.Tone.Halt
    var stopping by rememberSaveable { mutableStateOf(false) }
    RunTitle(epic, held)
    if (control.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    val canApprove = EpicRules.Action.Approve in EpicRules.actions(epic)
    hold?.let {
        // There is only one button to approve.
        val shown = if (canApprove) it.copy(actions = it.actions - EpicHold.Action.Approve) else it
        HoldCard(shown, true, enabled, control.canApproveHold(entry), control::resolve, onOpenSession)
    }
    AutoFixCard(control, halt, enabled)
    RunTimes(epic)
    val settings = EpicSettings(epic.run)
    ModePicks(settings.mode, enabled) {
        control.update(settings.copy(mode = it).patch(epic.run, start = false, running = epic.run.status == EpicRunStatus.running))
    }
    if (canApprove) {
        Line(stringResource(R.string.native_ios_epic_approval_hint), small = true)
        WideButton(stringResource(R.string.native_ios_epic_approve), enabled && control.canApprove(entry), Palette.Green) {
            control.perform(EpicRules.Action.Approve)
        }
    }
    for (action in EpicRules.actions(epic) - EpicRules.Action.Approve)
        WideButton(stringResource(actionText(action)), enabled) { control.perform(action) }
    when (epic.run.status) {
        EpicRunStatus.idle -> WideButton(stringResource(R.string.epic_start), enabled, Palette.Green, onSettings)
        EpicRunStatus.running,
        EpicRunStatus.paused -> WideButton(stringResource(R.string.native_ios_epic_stop), enabled, Palette.Red) { stopping = true }
        EpicRunStatus.unknown_default_open_api -> Unit
    }
    Setting(stringResource(R.string.native_ios_epic_agent), agentText(settings), enabled, onSettings)
    control.feedback?.let { FeedbackLine(it, control::clearFeedback) }
    if (stopping)
        Confirmation(
            stringResource(R.string.native_ios_epic_stop),
            stringResource(R.string.native_ios_epic_stop_message),
            stringResource(R.string.native_ios_epic_stop),
            { stopping = false },
            control::stop,
        )
}

@Composable
private fun RunTitle(epic: Epic, held: Boolean) =
    Title("${stringResource(R.string.epic_run_label)} · ${text(EpicText.run(epic, held) ?: words(R.string.native_ios_epic_idle))}")

/** How long it has been running, and when it may be done. */
@Composable
private fun RunTimes(epic: Epic) {
    val now by
        produceState(System.currentTimeMillis()) {
            while (true) {
                delay(CLOCK_MS)
                value = System.currentTimeMillis()
            }
        }
    val context = LocalContext.current
    EpicText.clock(epic, now)?.let { Line(text(it), Palette.Muted, small = true) }
    EpicText.forecast(epic) { asOf(context, it) }?.let { Line(text(it), Palette.Muted, small = true) }
}

@Composable
private fun agentText(settings: EpicSettings): String =
    listOf(
            settings.provider?.let { EpicText.cli(it) }?.let { text(it) } ?: stringResource(R.string.epic_provider_inherit),
            settings.model?.let { modelText(it, details = false) } ?: stringResource(R.string.newtask_model_default),
            effortText(settings.effort ?: "default"),
        )
        .joinToString(" · ")

@Composable
fun ModePicks(mode: EpicRunPatch.Mode, enabled: Boolean, onPick: (EpicRunPatch.Mode) -> Unit) =
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for ((option, label) in
            listOf(EpicRunPatch.Mode.auto to R.string.native_ios_epic_auto, EpicRunPatch.Mode.attended to R.string.native_ios_epic_attended)) {
            val name = stringResource(label)
            Pick(name, mode == option, name, enabled) { onPick(option) }
        }
    }

@Composable
private fun Steps(title: Int, steps: List<EpicChild>, parent: Long, sessionOf: (EpicChild) -> Session?, onOpen: (EpicChild) -> Unit) {
    if (steps.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Title(stringResource(title))
        for (step in steps)
            Box(Modifier.clickable { onOpen(step) }) {
                Card {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        StateDot(step)
                        Line("#${step.number} ${EpicText.step(step.title, parent)}", if (step.isMerged) Palette.Muted else Palette.Bright)
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Label(stringResource(EpicText.state(step)))
                        sessionOf(step)?.let { EpicRules.task(step, it) }?.let { Label(it, Palette.Amber) }
                        step.elsewhere?.let { Label(it.host.name, Palette.Blue) }
                        if (waits(step) && step.blockedBy.isNotEmpty())
                            Label(stringResource(R.string.native_ios_epic_waits_on, EpicText.numbers(step.blockedBy)))
                    }
                }
            }
    }
}

private const val CLOCK_MS = 20_000L
