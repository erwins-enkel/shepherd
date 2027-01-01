package run.shepherd.android.ui

import android.content.ActivityNotFoundException
import android.content.Intent
import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.net.toUri
import run.shepherd.android.R
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.epics.EpicText
import run.shepherd.android.herd.HerdHeartbeat
import run.shepherd.android.herd.HerdStepper
import run.shepherd.android.herd.SessionBadge
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.machines.Explanation

private val Chip = RoundedCornerShape(3.dp)

/** A session in the list. A screen reader reads it as one stop and offers its links and [HerdRow.actions] as actions. */
@Composable
fun SessionCardView(
    row: HerdRow,
    modifier: Modifier = Modifier,
    /** It is open beside the list. */
    opened: Boolean,
    onRefresh: () -> Unit,
    onAction: (SessionAction) -> Unit,
    onLongPress: () -> Unit,
    onExplain: (Explanation) -> Unit,
    /** Opens the settings of its repository; null when that is on another machine. */
    onRepo: (() -> Unit)?,
    onOpen: () -> Unit,
) {
    val card = row.card
    val tag = row.stageTag?.let { stringResource(it) }
    val open = rememberLinkOpener()
    val description = listOfNotNull(description(row, tag), row.chain?.let { text(EpicText.chain(it)) }, row.note?.let { text(it.label) }).joinToString(". ")
    val actions =
        card.badges.mapNotNull { badge ->
            badge.link?.let { link ->
                CustomAccessibilityAction(text(link.label)) {
                    open(link.url)
                    true
                }
            }
        } +
            row.actions.map { action ->
                CustomAccessibilityAction(stringResource(actionLabel(action, card.readyToMerge, card.shelved))) {
                    onAction(action)
                    true
                }
            } +
            listOfNotNull(
                row.note?.let { note ->
                    CustomAccessibilityAction(stringResource(R.string.newtask_info_aria, text(note.explanation.title))) {
                        onExplain(note.explanation)
                        true
                    }
                },
                onRepo?.let {
                    CustomAccessibilityAction(stringResource(R.string.reposettings_menu_open)) {
                        it()
                        true
                    }
                },
            ) +
            CustomAccessibilityAction(stringResource(R.string.native_detail_refresh)) {
                onRefresh()
                true
            }
    Column(
        modifier
            .fillMaxWidth()
            .background(if (opened) Palette.Panel2 else Palette.Panel, MaterialTheme.shapes.small)
            .border(1.dp, if (opened) Palette.Amber else Palette.Line, MaterialTheme.shapes.small)
            .clip(MaterialTheme.shapes.small)
            .combinedClickable(onLongClick = onLongPress, onClick = onOpen)
            .clearAndSetSemantics {
                contentDescription = description
                role = Role.Button
                if (opened) selected = true
                onClick {
                    onOpen()
                    true
                }
                customActions = actions
            }
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            card.title,
            color = Palette.Bright,
            fontWeight = FontWeight.SemiBold,
            style = MaterialTheme.typography.titleMedium,
            maxLines = lines(3),
            overflow = TextOverflow.Ellipsis,
        )
        FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            StatusText(card)
            tag?.let { Text(it, color = Palette.Muted, style = MaterialTheme.typography.labelLarge) }
            Text(card.age, color = Palette.Ink, style = MaterialTheme.typography.labelLarge)
        }
        if (card.badges.isNotEmpty())
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                card.badges.forEach { BadgeChip(it, open) }
            }
        // The last activity is the news; the prompt only helps while there is none.
        (card.summary ?: card.prompt).ifEmpty { null }?.let {
            Text(
                it,
                color = Palette.Ink,
                style = MaterialTheme.typography.bodyMedium,
                maxLines = lines(2),
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (card.heartbeat.isNotEmpty()) Heartbeat(card.heartbeat)
        FlowRow(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Text(metadata(row), color = Palette.Muted, style = MaterialTheme.typography.bodySmall)
            Progress(card.progress)
        }
        row.chain?.let { ChainStrip(it) }
        row.note?.let { IntegratedNoteView(it, onExplain) }
    }
}

/** At a large font a few lines hold too little, so nothing is cut off there. */
@Composable
private fun lines(count: Int): Int = if (LocalDensity.current.fontScale >= 1.5f) Int.MAX_VALUE else count

@Composable
private fun metadata(row: HerdRow): String {
    val since = row.origin.disconnectedSince
    val origin =
        listOfNotNull(
            row.origin.server?.let { stringResource(R.string.native_ios_server_hint, it) },
            since?.let { stringResource(R.string.remote_disconnected_line, asOf(LocalContext.current, it)) },
        )
    return (row.card.metadata.map { text(it) } + origin).joinToString(" · ")
}

@Composable
private fun description(row: HerdRow, tag: String?): String {
    val card = row.card
    val badges = card.badges.map { badge -> (listOf(badge.text) + badge.markers.map { it.text }).map { text(it) } }
    val progress = card.progress.description.map { text(it) }
    return listOfNotNull(
            card.title,
            text(card.statusWords),
            tag,
            stringResource(R.string.native_ios_session_age, card.age),
            badges.joinToString(", ") { it.joinToString(" ") },
            card.summary ?: card.prompt,
            // A finished pull request is the status already.
            progress.joinToString(", ").takeIf { card.progress.info.terminal == null },
            if (card.heartbeat.isEmpty()) null else stringResource(HerdHeartbeat.label(card.heartbeat)),
            metadata(row),
        )
        .filter { it.isNotEmpty() }
        .joinToString(". ")
}

/** The status with its colour and sign. */
@Composable
fun StatusText(card: SessionCard) =
    Text(
        "${statusGlyph(card)} ${text(card.statusWords)}",
        color = statusColor(card),
        fontWeight = FontWeight.Medium,
        style = MaterialTheme.typography.labelLarge,
    )

private fun statusGlyph(card: SessionCard): String =
    when {
        card.progress.info.terminal != null -> "○"
        card.readyToMerge -> "✓"
        card.status == SessionStatus.blocked -> "!"
        card.status == SessionStatus.done -> "○"
        else -> "●"
    }

private fun statusColor(card: SessionCard): Color =
    when {
        card.progress.info.terminal != null -> Palette.Muted
        card.readyToMerge -> Palette.Green
        card.status == SessionStatus.blocked -> Palette.Red
        card.status == SessionStatus.running -> Palette.Amber
        else -> Palette.Muted
    }

@Composable
private fun BadgeChip(badge: SessionBadge, open: (String) -> Unit) {
    val tint = color(badge.tint)
    FlowRow(
        Modifier.border(1.dp, tint.copy(alpha = 0.6f), Chip)
            .then(badge.link?.let { link -> Modifier.clickable { open(link.url) } } ?: Modifier)
            .padding(horizontal = 6.dp, vertical = 3.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(text(badge.text), color = tint, style = MaterialTheme.typography.labelMedium)
        badge.markers.forEach {
            Text(text(it.text), color = color(it.tint), style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
private fun Heartbeat(cells: List<HerdHeartbeat.Cell>) =
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        for (cell in cells) {
            val color =
                when {
                    cell.level == 0 -> Palette.Line
                    cell.error -> Palette.Red
                    cell.newest -> Palette.Amber
                    else -> Palette.Amber.copy(alpha = cell.level / 5f + 0.2f)
                }
            val outline = if (cell.error) Modifier.border(1.dp, Palette.Bright) else Modifier
            Box(Modifier.weight(1f).height(10.dp).background(color).then(outline))
        }
    }

@Composable
private fun Progress(stepper: HerdStepper) =
    Row(
        Modifier.padding(vertical = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        for (segment in stepper.segments) {
            val color = color(segment.tint)
            val shape = RoundedCornerShape(1.dp)
            // Steps that need the operator differ by size and outline, not only by colour.
            val size = Modifier.width(14.dp).height(if (segment.needsAttention) 8.dp else 4.dp)
            val fill = if (segment.hollow) Modifier else Modifier.background(color, shape)
            val outline =
                if (!segment.outlined) Modifier
                else Modifier.border(1.dp, if (segment.needsAttention) Palette.Bright else color, shape)
            Box(size.then(fill).then(outline))
        }
    }

/** Opens a web address in the browser. */
@Composable
fun rememberLinkOpener(): (String) -> Unit {
    val context = LocalContext.current
    return remember(context) {
        { url ->
            try {
                context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()))
            } catch (_: ActivityNotFoundException) {
                // No browser: at least show where it would have gone.
                Toast.makeText(context, url, Toast.LENGTH_LONG).show()
            }
        }
    }
}
