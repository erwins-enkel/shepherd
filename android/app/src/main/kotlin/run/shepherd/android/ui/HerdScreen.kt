package run.shepherd.android.ui

import android.content.Context
import android.text.format.DateUtils
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.server.ServerConnection

/** The home screen: the sessions of the server this phone is signed in to. */
@Composable
fun HerdScreen(connection: ServerConnection, model: HerdViewModel, onSettings: () -> Unit) {
    val state by model.state.collectAsStateWithLifecycle()
    var pickingRepo by rememberSaveable { mutableStateOf(false) }
    val refresh = connection.feed::refresh
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    connection.profile.name,
                    Modifier.weight(1f).semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleLarge,
                )
                TextButton(onSettings) { Text(stringResource(R.string.settings_title)) }
            }
            // The error screen says the same with more detail.
            if (state.content !is HerdContent.Failed) ConnectionLine(connection.profile.name, state.freshness)
            PullToRefreshBox(state.refreshing, refresh, Modifier.fillMaxSize()) {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    item("controls") {
                        Controls(
                            state,
                            onLens = model::pick,
                            onRepo = { pickingRepo = true },
                            onLayout = { model.groupByRepo(connection, it) },
                        )
                    }
                    if (state.incomplete)
                        item("incomplete") { Notice(stringResource(R.string.android_details_missing)) }
                    content(state, refresh, onToggle = { section ->
                        when (section) {
                            is HerdSection.Stage -> model.toggle(section.stage)
                            is HerdSection.Repo -> model.toggleRepo(connection, section.name)
                        }
                    })
                }
            }
        }
    }
    if (pickingRepo)
        RepoFilterSheet(
            state.repos,
            state.controls.repo,
            onPick = {
                model.pick(it)
                pickingRepo = false
            },
            onDismiss = { pickingRepo = false },
        )
}

@Composable
private fun Notice(text: String) =
    Column(Modifier.padding(horizontal = 4.dp)) { StatusLine(text, Palette.Amber) }

/** Says when the list isn't live. Read out when that changes. */
@Composable
private fun ConnectionLine(server: String, freshness: Freshness) {
    val text =
        when (freshness) {
            Freshness.Live -> return
            Freshness.Connecting -> stringResource(R.string.native_ios_connecting)
            is Freshness.Offline -> {
                val offline = stringResource(R.string.native_banner_offline, server)
                val since = freshness.since?.let { asOf(LocalContext.current, it) }
                if (since == null) offline else "$offline ${stringResource(R.string.native_ios_reconnect_not_live_at, since)}"
            }
        }
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
        StatusLine(text, if (freshness is Freshness.Offline) Palette.Red else Palette.Muted)
    }
}

/** The time, with the date unless it was today. */
private fun asOf(context: Context, time: Long): String {
    val date = if (DateUtils.isToday(time)) 0 else DateUtils.FORMAT_SHOW_DATE
    return DateUtils.formatDateTime(context, time, DateUtils.FORMAT_SHOW_TIME or date)
}

@Composable
private fun Controls(
    state: HerdUiState,
    onLens: (HerdLens) -> Unit,
    onRepo: () -> Unit,
    onLayout: (byRepo: Boolean) -> Unit,
) {
    val controls = state.controls
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Pick(stringResource(R.string.herd_seg_all), controls.lens == HerdLens.All, stringResource(R.string.herd_all_title)) {
            onLens(HerdLens.All)
        }
        Pick(
            stringResource(R.string.herd_seg_ready),
            controls.lens == HerdLens.Ready,
            stringResource(R.string.herd_ready_title),
        ) {
            onLens(HerdLens.Ready)
        }
        val repo = controls.repo ?: stringResource(R.string.repos_sheet_all)
        Pick("$repo ▾", controls.repo != null, "$repo, ${stringResource(R.string.repo_switcher_label)}", onRepo)
        val group = stringResource(R.string.herd_group_aria)
        for ((byRepo, label) in listOf(false to R.string.herd_group_stage, true to R.string.herd_group_repo)) {
            val text = stringResource(label)
            Pick(text, controls.layout.byRepo == byRepo, "$group $text") { onLayout(byRepo) }
        }
    }
}

@Composable
private fun Pick(text: String, selected: Boolean, description: String, onClick: () -> Unit) =
    FilterChip(
        selected = selected,
        onClick = onClick,
        label = { Text(text, Modifier.semantics { contentDescription = description }) },
        colors =
            FilterChipDefaults.filterChipColors(
                labelColor = Palette.Ink,
                selectedContainerColor = Palette.Amber.copy(alpha = 0.15f),
                selectedLabelColor = Palette.Amber,
            ),
        border =
            FilterChipDefaults.filterChipBorder(
                enabled = true,
                selected = selected,
                borderColor = Palette.Line,
                selectedBorderColor = Palette.Amber,
                selectedBorderWidth = 1.dp,
            ),
    )

private fun LazyListScope.content(state: HerdUiState, onRefresh: () -> Unit, onToggle: (HerdSection) -> Unit) {
    when (val content = state.content) {
        HerdContent.Loading ->
            item("loading") {
                val loading = stringResource(R.string.settings_loading)
                Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                    CircularProgressIndicator(Modifier.semantics { contentDescription = loading })
                }
            }
        is HerdContent.Failed ->
            item("failed") {
                Column(Modifier.padding(4.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    StatusLine(messageText(message(content.problem)), Palette.Red)
                    WideButton(stringResource(R.string.common_retry), enabled = !state.refreshing, onClick = onRefresh)
                }
            }
        is HerdContent.Empty ->
            item("empty") { Text(text(content.why), Modifier.padding(4.dp, 24.dp), color = Palette.Muted) }
        is HerdContent.Sections ->
            for (section in content.sections) {
                val key =
                    when (section) {
                        is HerdSection.Stage -> "stage ${section.stage}"
                        is HerdSection.Repo -> "repo ${section.name}"
                    }
                item(key, contentType = "heading") { SectionHeading(section) { onToggle(section) } }
                if (!section.collapsed)
                    items(section.rows, key = { "session ${it.card.id}" }, contentType = { "card" }) { row ->
                        // Still readable, but visibly not current.
                        val dim = if (state.freshness == Freshness.Live) 1f else 0.8f
                        SessionCardView(row, Modifier.alpha(dim), onRefresh)
                    }
            }
    }
}

@Composable
private fun SectionHeading(section: HerdSection, onToggle: () -> Unit) {
    val title =
        when (section) {
            is HerdSection.Stage -> section.heading?.let { text(it) } ?: return
            is HerdSection.Repo -> section.name
        }
    val expanded =
        stringResource(if (section.collapsed) R.string.native_ios_group_collapsed else R.string.native_ios_group_expanded)
    Column(
        Modifier.fillMaxWidth()
            .clickable(onClick = onToggle)
            .semantics(mergeDescendants = true) {
                heading()
                stateDescription = expanded
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = 4.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            "${if (section.collapsed) "▸" else "▾"} $title",
            Modifier.semantics { contentDescription = title },
            color = Palette.Ink,
            fontWeight = FontWeight.Medium,
            style = MaterialTheme.typography.titleSmall,
        )
        if (section is HerdSection.Repo)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                for (status in HerdStatus.entries) {
                    val count = section.counts[status] ?: continue
                    Text(
                        "${stringResource(statusLabel(status))} $count",
                        color = statusColor(status),
                        style = MaterialTheme.typography.labelMedium,
                    )
                }
            }
    }
}

private fun statusLabel(status: HerdStatus): Int =
    when (status) {
        HerdStatus.Running -> R.string.topbar_working_label
        HerdStatus.Idle -> R.string.topbar_idle_label
        HerdStatus.Blocked -> R.string.topbar_blocked_label
        HerdStatus.Merge -> R.string.topbar_merge_label
    }

private fun statusColor(status: HerdStatus) =
    when (status) {
        HerdStatus.Running -> Palette.Amber
        HerdStatus.Idle -> Palette.Muted
        HerdStatus.Blocked -> Palette.Red
        HerdStatus.Merge -> Palette.Green
    }
