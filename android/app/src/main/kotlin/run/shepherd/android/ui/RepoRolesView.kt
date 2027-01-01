package run.shepherd.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.repo.RepoRoles

/** Who reviews and who merges. Saved on their own, after a confirmation. */
@Composable
fun RepoRolesView(roles: RepoRoles) {
    var confirming by rememberSaveable { mutableStateOf(false) }
    Title(stringResource(R.string.native_repo_roles))
    Line(stringResource(R.string.automation_layers_separate), Palette.Muted, small = true)
    Loaded(roles) { result ->
        val reviewer = stringResource(R.string.native_repo_reviewer)
        val merger = stringResource(R.string.native_repo_merger)
        PlainField(roles.reviewer, reviewer, null, roles.editable, roles::typeReviewer)
        PlainField(roles.merger, merger, null, roles.editable, roles::typeMerger)
        val committed = listOf(reviewer to result.roles.reviewer, merger to result.roles.merger)
        result.pending?.let { pending ->
            for ((name, login) in committed) Line(stringResource(R.string.automation_layers_saved_value, name, login ?: "—"), Palette.Muted, small = true)
            PendingLink(pending.number, pending.url)
        }
        SaveProblemView(roles)
        if (roles.changed)
            WideButton(stringResource(R.string.native_repo_roles_review), enabled = roles.editable) { confirming = true }
        if (confirming) {
            val typed = listOf(roles.reviewer, roles.merger)
            val changes =
                committed.zip(typed) { (name, before), after -> "$name: ${before ?: "—"} → ${after.trim().ifEmpty { "—" }}" }
            Explanation(
                stringResource(R.string.native_repo_roles),
                changes + stringResource(R.string.native_repo_roles_footer) + "chore(shepherd): set repo roles",
                stringResource(R.string.native_repo_roles_save),
                onConfirm = roles::save,
            ) {
                confirming = false
            }
        }
    }
    Line(stringResource(R.string.native_repo_roles_footer), Palette.Muted, small = true)
}
