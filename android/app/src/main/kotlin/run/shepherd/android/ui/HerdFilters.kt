package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.SessionOrigin

/** How many sessions there are and what they are at (`IOSHerdTallies`). [picked] is the filter at work. */
@Composable
fun HerdTalliesRow(tallies: HerdTallies, picked: HerdStatus?, onPick: (HerdStatus) -> Unit, modifier: Modifier = Modifier) =
    FlowRow(modifier, horizontalArrangement = Arrangement.spacedBy(4.dp), itemVerticalAlignment = Alignment.CenterVertically) {
        val total = "${stringResource(R.string.native_herd_counter_total)}: ${tallies.total}"
        Text(
            tallies.total.toString(),
            Modifier.padding(end = 8.dp).semantics { contentDescription = total },
            color = Palette.Ink,
            style = MaterialTheme.typography.labelLarge,
        )
        for (status in HerdStatus.entries) StatusCount(status, tallies.counts[status] ?: 0, status == picked, repo = null) { onPick(status) }
    }

/** One number that filters by what it counts. [repo]: it counts only there. */
@Composable
fun StatusCount(status: HerdStatus, count: Int, selected: Boolean, repo: String?, onPick: () -> Unit) {
    val name = stringResource(status.label)
    val about =
        if (repo == null) stringResource(R.string.topbar_tally_status_aria, name, count.toString())
        else stringResource(R.string.herd_repo_count_aria, name, count.toString(), repo)
    val what = if (selected) stringResource(R.string.topbar_tally_clear_title) else stringResource(R.string.topbar_tally_filter_title, name)
    Box(
        Modifier.clickable(onClickLabel = what, role = Role.Button, onClick = onPick)
            .semantics(mergeDescendants = true) { this.selected = selected }
            .defaultMinSize(48.dp, 48.dp)
            .padding(horizontal = 4.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            "$name $count",
            Modifier.alpha(if (count == 0) 0.6f else 1f).semantics { contentDescription = about },
            color = statusColor(status),
            textDecoration = if (selected) TextDecoration.Underline else null,
            style = MaterialTheme.typography.labelLarge,
        )
    }
}

/** Every origin with how many sessions it would show. */
@Composable
fun OriginChips(counts: Map<SessionOrigin, Int>, picked: SessionOrigin?, onPick: (SessionOrigin?) -> Unit) =
    Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val what = stringResource(R.string.herd_origins_label)
        for (origin in listOf(null) + SessionOrigin.entries) {
            val text = "${stringResource(origin?.label ?: R.string.herd_origin_all)} ${if (origin == null) counts.values.sum() else counts[origin] ?: 0}"
            Pick(text, origin == picked, "$what: $text") { onPick(origin) }
        }
    }

private fun statusColor(status: HerdStatus) =
    when (status) {
        HerdStatus.Running -> Palette.Amber
        HerdStatus.Idle -> Palette.Muted
        HerdStatus.Blocked -> Palette.Red
        HerdStatus.Merge -> Palette.Green
    }
