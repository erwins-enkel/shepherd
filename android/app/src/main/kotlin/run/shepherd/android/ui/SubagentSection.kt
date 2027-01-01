package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.herd.SubagentRow

/** The agents that the session's agent started. [rows] is null while the server hasn't said. */
@Composable
fun SubagentSection(rows: List<SubagentRow>?) {
    val title = stringResource(R.string.subagents_section_title)
    if (rows == null) return Line("$title: ${stringResource(R.string.android_unknown)}", Palette.Muted, small = true)
    val live = rows.count { it.endedAt == null }
    val now by
        produceState(System.currentTimeMillis(), live > 0) {
            while (live > 0) {
                delay(1_000)
                value = System.currentTimeMillis()
            }
        }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
            Title(title)
            Line(stringResource(R.string.subagents_live_count, live.toString()), Palette.Muted, small = true)
        }
        for (row in rows)
            key(row.id) {
                Row(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}, Arrangement.spacedBy(8.dp)) {
                    Column(Modifier.weight(1f)) {
                        Line(row.title)
                        row.type?.let { Line(it, Palette.Muted, small = true) }
                    }
                    val working = row.endedAt == null
                    val status = stringResource(if (working) R.string.subagent_status_live else R.string.subagent_status_done)
                    Line("$status · ${row.duration(now)}", if (working) Palette.Amber else Palette.Muted, small = true)
                }
            }
    }
}
