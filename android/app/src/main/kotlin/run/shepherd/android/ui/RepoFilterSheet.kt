package run.shepherd.android.ui

import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import run.shepherd.android.R
import run.shepherd.android.herd.RepoChip

/** Picks the one repository to show, or all of them. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RepoFilterSheet(repos: List<RepoChip>, selected: String?, onPick: (String?) -> Unit, onDismiss: () -> Unit) {
    ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Palette.Panel) {
        LazyColumn {
            item {
                Text(
                    stringResource(R.string.repo_switcher_label),
                    Modifier.padding(horizontal = 20.dp, vertical = 8.dp).semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            item {
                Choice(stringResource(R.string.repos_sheet_all), repos.sumOf { it.count }, selected == null) { onPick(null) }
            }
            items(repos, key = { it.name }) { Choice(it.name, it.count, it.name == selected) { onPick(it.name) } }
        }
    }
}

@Composable
private fun Choice(name: String, count: Int, selected: Boolean, onClick: () -> Unit) =
    Row(
        Modifier.fillMaxWidth()
            .heightIn(min = 48.dp)
            .selectable(selected, role = Role.RadioButton, onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val color = if (selected) Palette.Amber else Palette.Ink
        Text(if (selected) "✓ $name" else name, Modifier.weight(1f), color = color)
        Text(count.toString(), Modifier.padding(start = 12.dp), color = Palette.Muted)
    }
