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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import run.shepherd.android.R
import run.shepherd.android.actions.ClearMerged
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.server.ServerConnection

private enum class NextSheet { Sort, Filter }

/** The home screen: what there is to do and what was done on the server this phone is signed in to. */
@Composable
fun HerdScreen(
    connection: ServerConnection,
    model: HerdViewModel,
    onOpen: (String) -> Unit,
    onRecap: (String) -> Unit,
    onEpic: (EpicKey) -> Unit,
    onNew: () -> Unit,
    onSettings: () -> Unit,
) {
    val state by model.state.collectAsStateWithLifecycle()
    var pickingRepo by rememberSaveable { mutableStateOf(false) }
    val queues = remember(connection) { connection.queues }
    val lens = state.controls.lens
    LifecycleStartEffect(queues, lens) {
        queues.show(lens)
        onStopOrDispose { queues.hide(lens) }
    }
    val finished = remember(connection) { connection.epics.completed }
    // Done has the finished sessions and the finished epics.
    var doneEpics by rememberSaveable { mutableStateOf(false) }
    val history = lens == HerdLens.Done && doneEpics
    LifecycleStartEffect(finished, history) {
        if (history) finished.showHistory()
        onStopOrDispose { if (history) finished.hideHistory() }
    }
    val feed by connection.feed.state.collectAsStateWithLifecycle()
    var band by rememberSaveable { mutableStateOf<Boolean?>(null) }
    val now = System.currentTimeMillis()
    // Each view has its own repositories, also those without a session.
    val repos =
        when {
            lens.ofSessions -> state.repos
            history -> HerdPartition.chipsOf(finished.history.value.map { it.repoPath })
            else -> HerdPartition.chipsOf(queues.repoPaths(lens))
        }
    val repo = repos.firstOrNull { it.name == state.controls.repo }
    var sheet by rememberSaveable(lens) { mutableStateOf<NextSheet?>(null) }
    var expanded by rememberSaveable { mutableStateOf(setOf<String>()) }
    val propose = taskProposal(connection) {
        queues.issue.close()
        queues.pullRequest.close()
        onNew()
    }
    val refresh: () -> Unit =
        when {
            lens.ofSessions -> connection.feed::refresh
            history -> ({ finished.history.read() })
            else -> queues::refresh
        }
    val refreshing =
        when {
            lens.ofSessions -> state.refreshing
            history -> finished.history.loading
            else -> queues.refreshing
        }
    val merged = remember(connection) { connection.actions }.merged
    OnLeave(merged, merged::cancel)
    // The one card whose buttons are uncovered, and the one whose sheet is open.
    var swiped by rememberSaveable { mutableStateOf<String?>(null) }
    var ending by rememberSaveable { mutableStateOf<String?>(null) }
    val list = rememberLazyListState()
    LaunchedEffect(list.isScrollInProgress) { if (list.isScrollInProgress) swiped = null }
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    connection.profile.name,
                    Modifier.weight(1f).semantics { heading() },
                    color = Palette.Bright,
                    style = MaterialTheme.typography.titleLarge,
                )
                TextButton(onNew) { Text(stringResource(R.string.newtask_title)) }
                TextButton(onSettings) { Text(stringResource(R.string.settings_title)) }
            }
            // The error screen says the same with more detail.
            if (!lens.ofSessions || state.content !is HerdContent.Failed) ConnectionLine(connection.profile.name, state.freshness)
            PullToRefreshBox(refreshing, refresh, Modifier.fillMaxSize()) {
                LazyColumn(
                    Modifier.fillMaxSize(),
                    list,
                    contentPadding = PaddingValues(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    item("controls") {
                        Controls(
                            state.controls,
                            repo?.name,
                            onLens = model::pick,
                            onRepo = { pickingRepo = true },
                            onLayout = { model.groupByRepo(connection, it) },
                        )
                    }
                    if (lens != HerdLens.Done && lens != HerdLens.Open)
                        landingBand(LandingRows(finished, feed, repo?.paths.orEmpty(), now, band, { band = it }, onOpen))
                    when (lens) {
                        HerdLens.Next ->
                            nextView(
                                queues,
                                NextPicks(
                                    repo?.name,
                                    repo?.paths.orEmpty(),
                                    state.controls.layout.nextSort,
                                    expanded,
                                    onExpand = { expanded = if (it in expanded) expanded - it else expanded + it },
                                    onSort = { sheet = NextSheet.Sort },
                                    onFilter = { sheet = NextSheet.Filter },
                                    onOpenSession = onOpen,
                                ),
                            )
                        HerdLens.Done -> {
                            item("done kind") { DoneKinds(doneEpics) { doneEpics = it } }
                            if (history) epicHistory(finished, repo?.name, repo?.paths.orEmpty(), feed.live, now)
                            else doneView(queues, repo?.name, repo?.paths.orEmpty(), now, onRecap)
                        }
                        HerdLens.Open -> openView(queues, repo?.name, repo?.paths.orEmpty(), now)
                        HerdLens.All,
                        HerdLens.Ready -> Unit
                    }
                    if (!lens.ofSessions) return@LazyColumn
                    if (state.incomplete)
                        item("incomplete") { Notice(stringResource(R.string.android_details_missing)) }
                    merged.feedback?.let { item("clear merged outcome") { FeedbackLine(it) { merged.feedback = null } } }
                    val clear: @Composable () -> Unit = {
                        ClearMergedButton(state, merged.busy) { merged.ask(state.merged) }
                    }
                    if (state.controls.layout.byRepo && state.merged.isNotEmpty()) item("clear merged") { clear() }
                    val epics = EpicRows(connection, model::unfold, onEpic, onOpen)
                    content(state, refresh, clear, epics, onToggle = { section ->
                        when (section) {
                            is HerdSection.Stage -> model.toggle(section.stage)
                            is HerdSection.Epic -> model.toggle(section.group.key)
                            is HerdSection.Repo -> model.toggleRepo(connection, section.name)
                        }
                    }) { row ->
                        val id = row.card.id
                        val actions = remember(connection, id) { connection.actions.of(id) }
                        SessionRow(
                            row,
                            actions,
                            dimmed = state.freshness != Freshness.Live,
                            swiped = swiped == id,
                            onSwiped = { open -> if (open) swiped = id else if (swiped == id) swiped = null },
                            onRefresh = refresh,
                            onAction = { action ->
                                swiped = null
                                if (action == SessionAction.End) ending = id
                                actions.choose(action)
                            },
                            onOpen = { onOpen(id) },
                        )
                    }
                }
            }
        }
    }
    if (pickingRepo)
        RepoFilterSheet(
            repos,
            repo?.name,
            onPick = {
                model.pick(it)
                pickingRepo = false
            },
            onDismiss = { pickingRepo = false },
        )
    when (sheet) {
        NextSheet.Sort ->
            UpNextSortSheet(
                state.controls.layout.nextSort,
                onPick = {
                    model.sortNext(connection, it)
                    sheet = null
                },
                onDismiss = { sheet = null },
            )
        NextSheet.Filter -> queues.filter?.let { UpNextFilterSheet(queues, it) { sheet = null } }
        null -> Unit
    }
    if (lens == HerdLens.Next) UpNextSheets(queues, propose)
    merged.question?.let { ClearMergedDialog(it, !merged.busy && state.freshness == Freshness.Live, merged::confirm, merged::cancel) }
    // Here and not in the row, which leaves the screen when the list moves.
    ending?.let { id ->
        val actions = remember(connection, id) { connection.actions.of(id) }
        OnLeave(actions, actions::leave)
        feed.herd.sessions.firstOrNull { it.id == id }?.let { ActionSheets(actions, it) }
    }
}

@Composable
private fun DoneKinds(epics: Boolean, onPick: (epics: Boolean) -> Unit) =
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val view = stringResource(R.string.herd_done_view_label)
        for ((option, label) in listOf(false to R.string.herd_done_view_sessions, true to R.string.herd_done_view_epics)) {
            val name = stringResource(label)
            Pick(name, epics == option, "$view: $name") { onPick(option) }
        }
    }

@Composable
private fun ClearMergedButton(state: HerdUiState, busy: Boolean, onClick: () -> Unit) {
    val what = stringResource(R.string.herd_clear_merged_title)
    val name = stringResource(R.string.herd_clear_merged_action)
    // Without the heading above it, and without a filter, it has to say what it is about.
    val scoped = state.controls.layout.byRepo && state.controls.repo == null
    TextButton(onClick, enabled = !busy && state.freshness == Freshness.Live) {
        Text(
            if (scoped) "${stringResource(R.string.herd_repo_actions_scope)} · $name" else name,
            Modifier.semantics { contentDescription = what },
        )
    }
}

@Composable
private fun ClearMergedDialog(
    question: ClearMerged.Question,
    enabled: Boolean,
    onConfirm: () -> Unit,
    onCancel: () -> Unit,
) =
    AlertDialog(
        onDismissRequest = onCancel,
        title = { Text(stringResource(R.string.clearmerged_title)) },
        text = {
            Text(question.lines.map { text(it) }.joinToString("\n\n"), Modifier.verticalScroll(rememberScrollState()))
        },
        confirmButton = {
            TextButton(onConfirm, enabled = enabled, colors = ButtonDefaults.textButtonColors(contentColor = Palette.Red)) {
                Text(stringResource(R.string.clearmerged_confirm, question.ids.size.toString()))
            }
        },
        dismissButton = { TextButton(onCancel) { Text(stringResource(R.string.common_cancel)) } },
    )

/** A card with its actions behind it and what became of the last one below it. */
@Composable
private fun SessionRow(
    row: HerdRow,
    actions: SessionActions,
    dimmed: Boolean,
    swiped: Boolean,
    onSwiped: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onAction: (SessionAction) -> Unit,
    onOpen: () -> Unit,
) {
    var menu by rememberSaveable { mutableStateOf(false) }
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        SwipeRow(swiped, onSwiped, enabled = row.actions.isNotEmpty(), actions = { SwipeActions(row, onAction) }) {
            SessionCardView(
                row,
                // Still readable, but visibly not current.
                Modifier.alpha(if (dimmed) 0.8f else 1f),
                onRefresh,
                onAction,
                onLongPress = { menu = row.actions.isNotEmpty() },
                onOpen = { if (swiped) onSwiped(false) else onOpen() },
            )
            QuickMenu(row, menu && row.actions.isNotEmpty(), { menu = false }, onAction)
        }
        ActionOutcome(actions, Modifier.padding(horizontal = 4.dp))
    }
}

@Composable
fun Notice(text: String) =
    Column(Modifier.padding(horizontal = 4.dp)) { StatusLine(text, Palette.Amber) }

/** Says when the list isn't live. Read out when that changes. */
@Composable
fun ConnectionLine(server: String, freshness: Freshness) {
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
fun asOf(context: Context, time: Long): String {
    val date = if (DateUtils.isToday(time)) 0 else DateUtils.FORMAT_SHOW_DATE
    return DateUtils.formatDateTime(context, time, DateUtils.FORMAT_SHOW_TIME or date)
}

@Composable
private fun Controls(
    controls: HerdControls,
    repo: String?,
    onLens: (HerdLens) -> Unit,
    onRepo: () -> Unit,
    onLayout: (byRepo: Boolean) -> Unit,
) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        for (lens in HerdLens.entries) {
            val (name, description) =
                when (lens) {
                    HerdLens.Next -> R.string.herd_seg_next to R.string.herd_next_title
                    HerdLens.All -> R.string.herd_seg_all to R.string.herd_all_title
                    HerdLens.Ready -> R.string.herd_seg_ready to R.string.herd_ready_title
                    HerdLens.Done -> R.string.herd_seg_done to R.string.herd_done_title
                    HerdLens.Open -> R.string.herd_seg_owed to R.string.herd_owed_title
                }
            Pick(stringResource(name), controls.lens == lens, stringResource(description)) { onLens(lens) }
        }
        val name = repo ?: stringResource(R.string.repos_sheet_all)
        Pick("$name ▾", repo != null, "$name, ${stringResource(R.string.repo_switcher_label)}", onClick = onRepo)
        if (!controls.lens.ofSessions) return@FlowRow
        val group = stringResource(R.string.herd_group_aria)
        for ((byRepo, label) in listOf(false to R.string.herd_group_stage, true to R.string.herd_group_repo)) {
            val text = stringResource(label)
            Pick(text, controls.layout.byRepo == byRepo, "$group $text") { onLayout(byRepo) }
        }
    }
}

@Composable
fun Pick(text: String, selected: Boolean, description: String, enabled: Boolean = true, onClick: () -> Unit) =
    FilterChip(
        selected = selected,
        onClick = onClick,
        enabled = enabled,
        label = { Text(text, Modifier.semantics { contentDescription = description }) },
        colors =
            FilterChipDefaults.filterChipColors(
                labelColor = Palette.Ink,
                selectedContainerColor = Palette.Amber.copy(alpha = 0.15f),
                selectedLabelColor = Palette.Amber,
            ),
        border =
            FilterChipDefaults.filterChipBorder(
                enabled = enabled,
                selected = selected,
                borderColor = Palette.Line,
                selectedBorderColor = Palette.Amber,
                selectedBorderWidth = 1.dp,
            ),
    )

private fun LazyListScope.content(
    state: HerdUiState,
    onRefresh: () -> Unit,
    clearMerged: @Composable () -> Unit,
    epics: EpicRows,
    onToggle: (HerdSection) -> Unit,
    card: @Composable (HerdRow) -> Unit,
) {
    when (val content = state.content) {
        HerdContent.Loading ->
            item("loading") { Loading() }
        is HerdContent.Failed ->
            item("failed") {
                Failure(content.problem, Modifier.padding(4.dp), retry = onRefresh.takeUnless { state.refreshing })
            }
        is HerdContent.Empty ->
            item("empty") { Text(text(content.why), Modifier.padding(4.dp, 24.dp), color = Palette.Muted) }
        is HerdContent.Sections ->
            for (section in content.sections) {
                if (section is HerdSection.Epic) {
                    epicSection(section, epics, { onToggle(section) }, card)
                    continue
                }
                val key =
                    when (section) {
                        is HerdSection.Stage -> "stage ${section.stage}"
                        is HerdSection.Repo -> "repo ${section.name}"
                        is HerdSection.Epic -> continue
                    }
                item(key, contentType = "heading") {
                    SectionHeading(section) { onToggle(section) }
                    if ((section as? HerdSection.Stage)?.stage == HerdStage.Merged) clearMerged()
                }
                if (!section.collapsed)
                    items(section.rows, key = { "session ${it.card.id}" }, contentType = { "card" }) { card(it) }
            }
    }
}

@Composable
private fun SectionHeading(section: HerdSection, onToggle: () -> Unit) {
    val title =
        when (section) {
            is HerdSection.Stage -> section.heading?.let { text(it) } ?: return
            is HerdSection.Repo -> section.name
            is HerdSection.Epic -> return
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
