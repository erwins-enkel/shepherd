package run.shepherd.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import java.io.Serializable
import java.util.UUID
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Repo
import run.shepherd.android.repo.RepoSettings
import run.shepherd.android.repo.RepoSettingsForm
import run.shepherd.android.server.ServerConnection

/** A screen of the repository settings. All but the directory belong to one server. */
sealed interface RepoPlace : Serializable {
    val server: UUID?

    data object Directory : RepoPlace {
        override val server = null

        private fun readResolve(): Any = Directory
    }

    data class Settings(override val server: UUID, val path: String) : RepoPlace

    /** The rules of a project on all its machines. */
    data class Rules(override val server: UUID, val slug: String) : RepoPlace

    /** What the server keeps for a repository that belongs to no project. */
    data class Local(override val server: UUID, val path: String) : RepoPlace
}

/** All repositories by server. */
@Composable
fun RepoDirectoryScreen(connections: List<ServerConnection>, onBack: () -> Unit, onOpen: (RepoPlace) -> Unit) =
    Surface {
        LazyColumn(
            Modifier.safeDrawingPadding().fillMaxWidth(),
            contentPadding = PaddingValues(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                SheetTitle(stringResource(R.string.reposettings_title))
                TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
            }
            for (connection in connections) {
                item(connection.profile.id.toString()) {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Title(connection.profile.name)
                        Loaded(connection.repos.list) {}
                    }
                }
                items(connection.repos.list.value.orEmpty(), { "${connection.profile.id} ${it.path}" }) { repo ->
                    val settings = connection.repos.settings(repo.path)
                    RepoRow(repo, settings, globalProvider(connection)) { onOpen(RepoPlace.Settings(connection.profile.id, repo.path)) }
                }
            }
        }
    }

@Composable
private fun RepoRow(repo: Repo, settings: RepoSettings, global: AgentProvider?, onOpen: () -> Unit) {
    LaunchedEffect(settings) { settings.load() }
    Column(
        Modifier.fillMaxWidth().clickable(role = Role.Button, onClick = onOpen).heightIn(min = 48.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Line(repo.name)
        Line(repo.path, Palette.Muted, small = true)
        val config = settings.value
        val problem = settings.loadProblem
        when {
            problem != null -> Line(problemText(problem), Palette.Red, small = true)
            config == null -> Line(stringResource(R.string.settings_loading), Palette.Muted, small = true)
            else -> {
                Line(configSummary(config, global), Palette.Muted, small = true)
                for (hint in RepoSettingsForm.hints(config)) Line(stringResource(hint), Palette.Amber, small = true)
            }
        }
    }
}
