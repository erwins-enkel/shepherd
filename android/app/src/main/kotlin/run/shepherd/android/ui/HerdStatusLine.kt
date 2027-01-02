package run.shepherd.android.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.usage.ServerUsage
import run.shepherd.android.usage.UsageRules

/** A readout: what a machine counted or named. */
internal val Readout = TextStyle(fontFamily = Mono, fontSize = 12.sp, lineHeight = 16.sp)

/** How the herd stands at a glance: the sessions by status, and the usage window that is nearest to its limit. Only to read. */
@Composable
fun HerdStatusLine(tallies: HerdTallies?, usages: List<ServerUsage>) {
    val now = System.currentTimeMillis()
    val windows = usages.flatMap { usage -> usage.state.collectAsStateWithLifecycle().value.let { if (it.current) it.windows else emptyList() } }
    val window = UsageRules.nearest(windows, now)
    val pct = window?.pct
    val herd = stringResource(R.string.topbar_status_line_label)
    val counts =
        tallies?.let { all ->
            listOf("${stringResource(R.string.native_herd_counter_total)}: ${all.total}") +
                HerdStatus.entries.map { "${stringResource(it.label)}: ${all.counts[it] ?: 0}" }
        } ?: listOf(stringResource(R.string.common_loading))
    val said = "$herd. ${(counts + listOfNotNull(window?.let { usageLine(it, now) })).joinToString(", ")}"
    Column(Modifier.fillMaxWidth().background(Palette.Head).clearAndSetSemantics { contentDescription = said }) {
        FlowRow(
            Modifier.fillMaxWidth().heightIn(min = 30.dp).padding(horizontal = 16.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            itemVerticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.heightIn(min = 30.dp), Arrangement.spacedBy(16.dp), Alignment.CenterVertically) {
                Text(tallies?.total?.toString() ?: "—", color = Palette.Bright, style = Readout)
                for (status in HerdStatus.entries)
                    Row(horizontalArrangement = Arrangement.spacedBy(5.dp), verticalAlignment = Alignment.CenterVertically) {
                        StatusMark(status)
                        Text(tallies?.let { "${it.counts[status] ?: 0}" } ?: "—", color = Palette.Bright, style = Readout)
                    }
            }
            if (window != null && pct != null)
                Row(Modifier.heightIn(min = 30.dp), Arrangement.spacedBy(6.dp), Alignment.CenterVertically) {
                    Text(stringResource(window.span.short), color = Palette.Muted, style = Readout)
                    Text("${pct.toInt()}%", color = gauge(pct, calm = Palette.Bright), style = Readout)
                }
        }
        Box(Modifier.fillMaxWidth().height(2.dp).background(Palette.Line)) {
            if (pct != null) Box(Modifier.fillMaxWidth(UsageRules.fill(pct)).height(2.dp).background(gauge(pct, calm = Palette.Muted)))
        }
    }
}

/** Louder only when it matters, and never in the amber of the working ones. */
private fun gauge(pct: Double, calm: Color): Color =
    when {
        pct > UsageRules.RED -> Palette.RedText
        pct > UsageRules.AMBER -> Palette.Bright
        else -> calm
    }

/** The sign of a status: they differ in shape too. */
@Composable
fun StatusMark(status: HerdStatus) =
    Canvas(Modifier.size(10.dp)) {
        when (status) {
            HerdStatus.Running -> drawCircle(Palette.Amber, 4.dp.toPx())
            HerdStatus.Idle ->
                drawCircle(
                    Palette.Muted,
                    3.5.dp.toPx(),
                    style = Stroke(1.2.dp.toPx(), pathEffect = PathEffect.dashPathEffect(floatArrayOf(2.dp.toPx(), 1.5.dp.toPx()))),
                )
            HerdStatus.Blocked -> exclamation(Palette.Red)
            HerdStatus.Merge -> check(Palette.Green)
        }
    }

internal fun DrawScope.exclamation(color: Color) {
    val x = center.x
    drawLine(color, Offset(x, size.height * 0.08f), Offset(x, size.height * 0.64f), 2.dp.toPx())
    drawCircle(color, 1.2.dp.toPx(), Offset(x, size.height * 0.88f))
}

internal fun DrawScope.check(color: Color) {
    val path =
        Path().apply {
            moveTo(size.width * 0.12f, size.height * 0.54f)
            lineTo(size.width * 0.38f, size.height * 0.79f)
            lineTo(size.width * 0.88f, size.height * 0.2f)
        }
    drawPath(path, color, style = Stroke(1.8.dp.toPx()))
}
