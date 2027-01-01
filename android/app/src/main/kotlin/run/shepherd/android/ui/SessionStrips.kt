package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.Pulse
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.actions.SessionPulse
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HandoffWords
import run.shepherd.android.herd.HerdData
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.merge.ProgressStrip

/** A note across the screen, with its colour along the edge. */
@Composable
private fun Strip(tint: Color, content: @Composable ColumnScope.() -> Unit) =
    Column(
        Modifier.fillMaxWidth()
            .background(tint.copy(alpha = 0.08f))
            .drawBehind { drawRect(tint, Offset.Zero, Size(2.dp.toPx(), size.height)) }
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
        content = content,
    )

/** How far the move to another CLI is (`IOSProviderHandoffStrip.swift`). A tap shows what it means. */
@Composable
fun HandoffStrip(handoff: ProviderHandoffStatus) {
    val words = HandoffWords.of(handoff)
    var open by rememberSaveable(handoff.id) { mutableStateOf(false) }
    val tint =
        when (words.tone) {
            HandoffWords.Tone.Quiet -> Palette.Muted
            HandoffWords.Tone.Attention -> Palette.Amber
            HandoffWords.Tone.Warning -> Palette.Red
        }
    val state = stringResource(if (open) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
    Strip(tint) {
        Text(
            "${if (open) "▾" else "▸"} ${text(words.summary)}",
            Modifier.fillMaxWidth()
                .clickable(role = Role.Button) { open = !open }
                .semantics { stateDescription = state }
                .heightIn(min = 48.dp)
                .wrapContentHeight(Alignment.CenterVertically),
            color = tint,
            style = MaterialTheme.typography.bodyMedium,
        )
        if (!open) return@Strip
        Line(text(words.route), small = true)
        for (note in words.notes) Line(text(note), small = true)
        if (words.gaps.isNotEmpty()) {
            Line(stringResource(R.string.handoff_partial), Palette.Amber, small = true)
            Line(stringResource(R.string.handoff_gaps), Palette.Bright, small = true)
            for (gap in words.gaps) Line("• ${text(gap)}", small = true)
        }
    }
}

/** The time, often enough for what is counted in minutes. */
@Composable
private fun rememberMinuteClock(): Long {
    val now by
        produceState(System.currentTimeMillis()) {
            while (true) {
                delay(15.seconds)
                value = System.currentTimeMillis()
            }
        }
    return now
}

/** CI that hangs or an agent that goes in circles, and what to do about it (`IOSPulseActionStrip.swift`). */
@Composable
fun PulseStrip(actions: SessionActions, at: PrSituation, herd: HerdData) {
    val work = actions.pulse
    val now = rememberMinuteClock()
    val key = SessionPulse.steersKey(at)
    LaunchedEffect(work, key, at.writable) { if (key != null && at.writable) work.readSteers() }
    LaunchedEffect(work, at, now) { work.sync() }
    if (at.reviewing || at.session.status == SessionStatus.archived) return
    val pulse = Pulse.of(at.session, at.git, work.steers, now)
    val polling = herd.activity[at.session.id]?.ciPolling?.takeIf { at.session.status == SessionStatus.running }
    if (pulse == null && polling == null) return
    Strip(if (pulse is Pulse.Looping) Palette.Red else Palette.Amber) {
        if (pulse != null) {
            Line(text(pulse.title), Palette.Bright)
            Line(text(pulse.summary(now)), small = true)
            PulseActions(actions, at, pulse)
        }
        if (polling != null) {
            Line("${stringResource(R.string.pulse_section_polling)} · ${text(Pulse.polling(polling))}", Palette.Amber, small = true)
            Line(stringResource(R.string.pulse_polling_note), Palette.Muted, small = true)
        }
    }
    if (work.asking != null)
        AlertDialog(
            onDismissRequest = work::cancelRestart,
            text = { Text(Pulse.shortName(work.asking.orEmpty())) },
            confirmButton = {
                TextButton(work::confirmRestart, colors = ButtonDefaults.textButtonColors(contentColor = Palette.Red)) {
                    Text(stringResource(R.string.pulseactions_rerun_confirm))
                }
            },
            dismissButton = { TextButton(work::cancelRestart) { Text(stringResource(R.string.common_cancel)) } },
        )
}

@Composable
private fun PulseActions(actions: SessionActions, at: PrSituation, pulse: Pulse) {
    val work = actions.pulse
    val free = at.writable && !actions.busy
    val browse = rememberLinkOpener()
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        when (pulse) {
            is Pulse.Overdue -> {
                MergeRowRules.webUrl(pulse.job.url)?.let { url ->
                    TextButton({ browse(url) }) { Text(stringResource(R.string.pulseactions_open_run)) }
                }
                val restarting = work.isRestarting(pulse.job.name)
                TextButton({ work.askRestart(pulse.job.name) }, enabled = free && !restarting) {
                    Text(stringResource(if (restarting) R.string.pulseactions_rerun_busy else R.string.pulseactions_rerun))
                }
            }
            is Pulse.Looping -> {
                if (actions.autopilot?.on == true)
                    TextButton(work::takeOver, enabled = free) { Text(stringResource(R.string.pulseactions_take_over)) }
                if (at.session.status == SessionStatus.running)
                    TextButton(work::stop, enabled = free) { Text(stringResource(R.string.pulseactions_stop)) }
            }
        }
    }
}

/** What goes on around the pull request while the conversation is open (`IOSProgressStrip.swift`). */
@Composable
fun ProgressLine(actions: SessionActions, session: Session, herd: HerdData) {
    val now = rememberMinuteClock()
    val git = herd.git[session.id]
    val reviewing = session.id in herd.criticRunning
    val strip =
        ProgressStrip.of(
            git,
            criticRunning = reviewing,
            planReviewRunning = session.id in herd.planReviewRunning,
            verdict = herd.verdicts[session.id],
            autoAddress = actions.repo?.autoAddressEnabled == true,
            pulseShown = !reviewing && Pulse.of(session, git, actions.pulse.steers, now) != null,
            wait = ProgressStrip.waitOf(session.id, herd.autoMerge.orEmpty().values),
            handedBack = session.autopilotPaused,
        ) ?: return
    val tint =
        when (strip) {
            is ProgressStrip.Review -> if (strip.watch) Palette.Muted else Palette.Amber
            is ProgressStrip.Ci -> Palette.Amber
            is ProgressStrip.AutoMerge -> if (strip.yours) Palette.Amber else Palette.Blue
        }
    Strip(tint) { Line(text(strip.text(git?.headSha, session.autopilotPaused)), small = true) }
}
