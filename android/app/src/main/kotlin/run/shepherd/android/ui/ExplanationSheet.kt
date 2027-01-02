package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.machines.Explanation

/** What an ⓘ explains. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ExplanationSheet(explanation: Explanation, onDismiss: () -> Unit) =
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 20.dp).padding(bottom = 20.dp).navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text(explanation.title),
                Modifier.semantics { heading() },
                color = Palette.Bright,
                style = MaterialTheme.typography.titleMedium,
            )
            Text(text(explanation.summary), color = Palette.Ink)
            for (section in explanation.sections)
                Column {
                    Text(text(section.label), color = Palette.Amber, style = MaterialTheme.typography.labelLarge)
                    Text(text(section.text), color = Palette.Ink)
                }
        }
    }

/** Something with an ⓘ behind it. */
@Composable
fun Explained(explanation: Explanation, onExplain: (Explanation) -> Unit, content: @Composable RowScope.() -> Unit) =
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        content()
        val about = stringResource(R.string.newtask_info_aria, text(explanation.title))
        TextButton({ onExplain(explanation) }) { Text("ⓘ", Modifier.semantics { contentDescription = about }, color = Palette.Muted) }
    }
