package run.shepherd.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.RemoteEpic
import run.shepherd.android.epics.ArchivedReview
import run.shepherd.android.epics.EpicAutoFix
import run.shepherd.android.epics.EpicChain
import run.shepherd.android.epics.EpicCues
import run.shepherd.android.epics.EpicFold
import run.shepherd.android.epics.EpicHold
import run.shepherd.android.epics.EpicRules
import run.shepherd.android.epics.EpicText
import run.shepherd.android.epics.MeterTone
import run.shepherd.android.epics.disconnected
import run.shepherd.android.epics.isInFlight
import run.shepherd.android.epics.isMerged
import run.shepherd.android.epics.isReady
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.server.ServerConnection

/** What the epics in the session list need. */
class EpicRows(
    val connection: ServerConnection,
    /** The epic that is open beside the list. */
    val opened: ServerEpic?,
    val onUnfold: (ServerEpic) -> Unit,
    val onOpen: (ServerEpic) -> Unit,
    val onOpenSession: (SessionKey) -> Unit,
)

/** An epic's heading, its sessions, and its other steps (`IOSEpicGroupHeader.swift`, `IOSEpicFoldRow.swift`). */
fun LazyListScope.epicSection(section: HerdSection.Epic, epics: EpicRows, onToggle: () -> Unit, card: @Composable (HerdRow) -> Unit) {
    val group = section.group
    val epic = section.epic
    val name = "epic ${section.server} ${epic.host.orEmpty()} ${group.key.repo}#${group.key.parent}"
    val inset = InsetRows(this)
    inset.item(name, contentType = "epic") { if (group.remote == null) OwnHeader(section, epics, onToggle) else RemoteHeader(section, group.remote, epics, onToggle) }
    if (section.collapsed) return
    items(section.rows, key = { it.key }, contentType = { "card" }) { Box(Modifier.padding(start = 12.dp)) { card(it) } }
    inset.items(group.reviews, key = { "$name review ${it.issue}" }) { ReviewRow(it) }
    group.fold?.let { fold ->
        inset.item("$name fold") { Fold(fold, group.key.parent, section.unfolded, { epics.onUnfold(epic) }) { epics.onOpen(epic) } }
    }
}

/** What the epic is and how far it got. [place] is said beside its repository. */
@Composable
private fun Heading(section: HerdSection.Epic, epics: EpicRows, onToggle: () -> Unit, place: @Composable () -> Unit = {}) {
    val group = section.group
    val digest = group.digest
    val held = group.halt != null || group.hold?.tone == EpicHold.Tone.Halt
    Row(verticalAlignment = Alignment.Top) {
        val toggle = stringResource(if (section.collapsed) R.string.native_ios_epic_expand else R.string.native_ios_epic_collapse)
        TextButton(onToggle, Modifier.semantics { contentDescription = "$toggle #${group.key.parent}" }) {
            Text(if (section.collapsed) "▸" else "▾", Modifier.clearAndSetSemantics {}, color = Palette.Blue)
        }
        val open = stringResource(R.string.native_ios_epic_detail, group.key.parent.toString())
        Column(
            Modifier.weight(1f)
                .clickable(onClickLabel = open) { epics.onOpen(section.epic) }
                .semantics(mergeDescendants = true) { heading() }
                .heightIn(min = 48.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Label(group.repo)
                Label(
                    digest?.let { stringResource(R.string.epic_badge, it.merged.toString(), it.total.toString()) }
                        ?: stringResource(R.string.upnext_pill_epic),
                    Palette.Blue,
                )
                place()
            }
            digest?.let { Meter(it.meter) }
            Text(
                listOfNotNull(digest?.let { EpicText.title(it.epic.parentTitle) }, "#${group.key.parent}").joinToString(" "),
                color = Palette.Bright,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                if (digest != null) {
                    EpicText.run(digest.epic, held)?.let { Label(text(it), if (held) Palette.Red else Palette.Amber) }
                    section.clock?.let { Label(text(it)) }
                    EpicText.stage(digest)?.let { Label(text(it)) }
                }
                Cues(group.cues)
            }
            if (section.above > 0) Label(stringResource(R.string.herd_repo_in_groups_above, section.above.toString()))
            if (group.sessionless) {
                val paused = digest?.epic?.run?.status == EpicRunStatus.paused
                Label(stringResource(if (paused) R.string.epic_sessionless_paused else R.string.epic_sessionless_running))
            }
        }
    }
}

/** Where the epic runs, and nothing to press but what opens something. */
@Composable
private fun RemoteHeader(section: HerdSection.Epic, remote: RemoteEpic, epics: EpicRows, onToggle: () -> Unit) {
    val group = section.group
    Column(Modifier.fillMaxWidth().padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Heading(section, epics, onToggle) { Label(remote.host.name, Palette.Blue) }
        if (remote.disconnected)
            StatusLine(stringResource(R.string.remote_disconnected_line, asOf(LocalContext.current, remote.connection.since)), Palette.Red)
        EpicAutoFix.short(group.halt, null)?.let { why ->
            Card(Palette.Red) {
                Line(stringResource(R.string.epic_row_halt_lead), Palette.Red)
                Line(text(why), small = true)
            }
        }
        group.hold?.let { HoldCard(it, false, false, false, {}) { id -> epics.onOpenSession(SessionKey(section.server, id)) } }
    }
}

@Composable
private fun OwnHeader(section: HerdSection.Epic, epics: EpicRows, onToggle: () -> Unit) {
    val group = section.group
    val digest = group.digest
    val control = remember(epics.connection, group.key) { epics.connection.epics.control(group.key) }
    val entries by remember(epics.connection) { epics.connection.epics.directory.entries }.collectAsStateWithLifecycle()
    val feed by epics.connection.feed.state.collectAsStateWithLifecycle()
    val entry = entries[group.key]
    val enabled = feed.live && !control.busy
    // What the drain calls the reason is only one of the causes.
    if (group.halt != null) LaunchedEffect(control, group.halt, feed.live) { if (feed.live) control.readBlockers() }
    Column(Modifier.fillMaxWidth().padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Heading(section, epics, onToggle)
        if (entry?.problem != null) Line(stringResource(R.string.native_ios_epic_load_failed), Palette.Red, small = true)
        if (digest != null) {
            // The hold has the same button.
            val actions =
                EpicRules.actions(digest.epic).filter { it != EpicRules.Action.Approve || EpicHold.Action.Approve !in group.hold?.actions.orEmpty() }
            FlowRow(Modifier.padding(start = 40.dp)) {
                for (action in actions) {
                    val usable = enabled && (action != EpicRules.Action.Approve || control.canApprove(entry))
                    TextButton({ control.perform(action) }, enabled = usable) { Text(stringResource(actionText(action))) }
                }
            }
        }
        if (control.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
        EpicAutoFix.short(group.halt, control.blockers)?.let { why ->
            Card(Palette.Red) {
                Line(stringResource(R.string.epic_row_halt_lead), Palette.Red)
                Line(text(why), small = true)
                val offered = control.blockers?.let { EpicAutoFix.selected(it, null) } != null
                TextButton({ epics.onOpen(section.epic) }) {
                    Text(stringResource(if (offered) R.string.epic_row_fix else R.string.native_ios_epic_row_halt_details))
                }
            }
        }
        group.hold?.let { HoldCard(it, false, enabled, control.canApproveHold(entry), control::resolve) { epics.onOpenSession(SessionKey(section.server, it)) } }
        control.feedback?.let { FeedbackLine(it, control::clearFeedback, Palette.Ink) }
    }
    // The epic beside the list asks itself.
    if (epics.opened != section.epic) control.takeover?.let { TakeoverQuestion(group.key.parent, it, control) }
}

@Composable
fun Label(text: String, color: Color = Palette.Muted) = Text(text, color = color, style = MaterialTheme.typography.labelMedium)

fun actionText(action: EpicRules.Action): Int =
    when (action) {
        EpicRules.Action.Pause -> R.string.epic_pause
        EpicRules.Action.Resume -> R.string.native_ios_epic_resume
        EpicRules.Action.Approve -> R.string.native_ios_epic_approve
    }

@Composable
private fun Cues(cues: EpicCues) {
    val all =
        listOf(
            Triple(cues.ciFailed, R.string.epic_group_cue_ci_failed, Palette.Red),
            Triple(cues.needsRework, R.string.epic_group_cue_changes_requested, Palette.Ink),
            Triple(cues.mergeBlocked, R.string.epic_group_cue_merge_blocked, Palette.Red),
            Triple(cues.ready, R.string.epic_group_cue_ready, Palette.Green),
            Triple(cues.blocked, R.string.epic_group_cue_blocked, Palette.Red),
        )
    for ((count, text, color) in all) if (count > 0) Label(stringResource(text, count.toString()), color)
}

/** One bar per child. The badge next to it says the same in numbers. */
@Composable
fun Meter(tones: List<MeterTone>) =
    Row(Modifier.fillMaxWidth().clearAndSetSemantics {}, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        for (tone in tones) {
            val color =
                when (tone) {
                    MeterTone.Merged -> Palette.Blue
                    MeterTone.InFlight -> Palette.Amber
                    MeterTone.Rest -> Palette.Line
                }
            Box(Modifier.weight(1f).height(4.dp).background(color))
        }
    }

/** Colour only repeats what is written next to it. */
@Composable
fun StateDot(child: EpicChild) {
    val color =
        when {
            child.isMerged -> Palette.Blue
            child.isInFlight -> Palette.Amber
            child.isReady -> Palette.Green
            else -> Palette.Muted
        }
    Box(Modifier.size(8.dp).background(color, CircleShape))
}

@Composable
private fun ReviewRow(review: ArchivedReview) {
    val open = rememberLinkOpener()
    val url = review.url
    Box(Modifier.padding(start = 12.dp).then(if (url == null) Modifier else Modifier.clickable { open(url) })) {
        Card {
            Line("#${review.issue} ${review.title}")
            Line(
                "${stringResource(R.string.native_ios_epic_open_pr, review.number.toString())} · ${stringResource(R.string.epic_archived_review_status)}",
                if (url == null) Palette.Muted else Palette.Ink,
                small = true,
            )
        }
    }
}

@Composable
private fun Fold(fold: EpicFold, parent: Long, unfolded: Boolean, onToggle: () -> Unit, onOpen: () -> Unit) =
    Column(Modifier.fillMaxWidth().padding(start = 12.dp).border(1.dp, Palette.Line, MaterialTheme.shapes.small)) {
        val state = stringResource(if (unfolded) R.string.native_ios_group_expanded else R.string.native_ios_group_collapsed)
        FlowRow(
            Modifier.fillMaxWidth()
                .clickable(onClick = onToggle)
                .semantics(mergeDescendants = true) { stateDescription = state }
                .heightIn(min = 48.dp)
                .padding(12.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Label(stringResource(R.string.native_ios_epic_more_steps, fold.count.toString()), Palette.Ink)
            when (val summary = fold.summary) {
                is EpicFold.Summary.Ready -> Label(stringResource(R.string.native_ios_epic_fold_ready, summary.count.toString()), Palette.Green)
                is EpicFold.Summary.Waiting -> Label(stringResource(R.string.native_ios_epic_fold_next_after, EpicText.numbers(summary.on)))
                null -> Unit
            }
        }
        if (unfolded)
            for (stage in fold.stages) {
                Box(Modifier.padding(horizontal = 12.dp, vertical = 4.dp).semantics { heading() }) {
                    Label(
                        if (stage.after.isEmpty()) stringResource(R.string.native_ios_epic_stage_only, stage.index.toString())
                        else stringResource(R.string.native_ios_epic_stage_after, stage.index.toString(), EpicText.numbers(stage.after))
                    )
                }
                for (item in stage.items) FoldedStep(item, parent, onOpen)
            }
    }

@Composable
private fun FoldedStep(item: EpicFold.Item, parent: Long, onOpen: () -> Unit) {
    val state = stringResource(EpicText.state(item.child))
    Row(
        Modifier.fillMaxWidth()
            .clickable(onClick = onOpen)
            .semantics(mergeDescendants = true) { stateDescription = state }
            .heightIn(min = 48.dp)
            .padding(horizontal = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StateDot(item.child)
        Text(
            "#${item.child.number} ${EpicText.step(item.child.title, parent)}",
            Modifier.weight(1f),
            color = Palette.Ink,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.bodyMedium,
        )
        if (item.unlocks > 0) Label(stringResource(R.string.native_ios_epic_frees, item.unlocks.toString()))
    }
}

/** What a step needs, where it is, and what it makes possible (`IOSEpicChainStrip.swift`). */
@Composable
fun ChainStrip(chain: EpicChain) {
    val sentence = text(EpicText.chain(chain))
    Row(
        Modifier.fillMaxWidth().clearAndSetSemantics { contentDescription = sentence },
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(Modifier.weight(1f)) {
            Label(stringResource(R.string.native_ios_epic_needs))
            Label(text(EpicText.needs(chain, limit = 2)), if (chain.needs.all { it.merged }) Palette.Ink else Palette.Bright)
        }
        Column {
            Label(stringResource(R.string.native_ios_epic_stage, chain.stage.toString(), chain.stageCount.toString()), Palette.Blue)
            Label("→ #${chain.number} →", Palette.Bright)
        }
        Column(Modifier.weight(1f)) {
            Label(stringResource(R.string.childrun_step_unlocks))
            Label(if (chain.unlocks.isEmpty()) stringResource(R.string.native_ios_epic_unlocks_none) else EpicText.numbers(chain.unlocks), Palette.Ink)
            if (chain.isLast) Label(stringResource(R.string.native_ios_epic_lands_next))
            if (chain.parallel >= 2) Label(stringResource(R.string.native_ios_epic_parallel, chain.parallel.toString()))
        }
    }
}
