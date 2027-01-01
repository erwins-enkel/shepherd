package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.epics.IntegratedNote
import run.shepherd.android.epics.PendingSettle
import run.shepherd.android.machines.Explanation

/** Says that the work is in its epic. A tap explains it. */
@Composable
fun IntegratedNoteView(note: IntegratedNote, onExplain: (Explanation) -> Unit) =
    Text(
        "${if (note.warns) "!" else "✓"} ${text(note.label)} ⓘ",
        Modifier.fillMaxWidth()
            .clickable(
                onClickLabel = stringResource(R.string.newtask_info_aria, text(note.explanation.title)),
                role = Role.Button,
            ) {
                onExplain(note.explanation)
            }
            .heightIn(min = 48.dp)
            .wrapContentHeight(Alignment.CenterVertically),
        color = if (note.warns) Palette.Amber else Palette.Muted,
        style = MaterialTheme.typography.labelMedium,
    )

/** A session that is to be closed on a machine this phone sees no sessions of. */
@Composable
fun PendingSettleRow(settle: PendingSettle, onExplain: (Explanation) -> Unit) {
    val description = text(settle.description)
    Column(Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
        Text(
            "${settle.host.name} #${settle.issue}",
            Modifier.clearAndSetSemantics { contentDescription = description },
            color = Palette.Muted,
            style = MaterialTheme.typography.labelLarge,
        )
        IntegratedNoteView(settle.note, onExplain)
    }
}
