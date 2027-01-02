package run.shepherd.android.ui

import android.content.Context
import android.text.format.DateUtils
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyItemScope
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleStartEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.util.UUID
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.ClearMerged
import run.shepherd.android.actions.PrSituation
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.actions.SessionActions
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.herd.words
import run.shepherd.android.machines.Explanation
import run.shepherd.android.prompts.requests
import run.shepherd.android.queues.BatchStart
import run.shepherd.android.queues.DoneRules
import run.shepherd.android.queues.OwedWay
import run.shepherd.android.queues.QueueSource
import run.shepherd.android.queues.ServerQueues
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerConnection

/** Gives the rows of one server keys of their own: two servers may have the same session, task or repository. */
private class ServerRows(private val list: LazyListScope, private val server: UUID) : LazyListScope by list {
    override fun item(key: Any?, contentType: Any?, content: @Composable LazyItemScope.() -> Unit) =
        list.item(key?.let { "$server $it" }, contentType, content)

    override fun items(
        count: Int,
        key: ((index: Int) -> Any)?,
        contentType: (index: Int) -> Any?,
        itemContent: @Composable LazyItemScope.(index: Int) -> Unit,
    ) = list.items(count, key?.let { { index -> "$server ${it(index)}" } }, contentType, itemContent)
}

/** For what isn't a row of the ledger: it keeps its distance to the edges and to the next one. */
class InsetRows(private val list: LazyListScope) : LazyListScope by list {
    override fun item(key: Any?, contentType: Any?, content: @Composable LazyItemScope.() -> Unit) =
        list.item(key, contentType) { Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) { content() } }

    override fun items(
        count: Int,
        key: ((index: Int) -> Any)?,
        contentType: (index: Int) -> Any?,
        itemContent: @Composable LazyItemScope.(index: Int) -> Unit,
    ) = list.items(count, key, contentType) { Box(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)) { itemContent(it) } }
}

/** What the list shows at one moment: what the rules made of it, and what they made it from. */
private class Shown(val state: HerdUiState, val feeds: Map<ServerConnection, FeedState>)

/** What [connection] shows while [lens] is on the screen is kept up to date. */
@Composable
private fun Follow(connection: ServerConnection, lens: HerdLens, history: Boolean) {
    val queues = remember(connection) { connection.queues }
    LifecycleStartEffect(queues, lens) {
        queues.show(lens)
        onStopOrDispose { queues.hide(lens) }
    }
    val finished = remember(connection) { connection.epics.completed }
    LifecycleStartEffect(finished, history) {
        if (history) finished.showHistory()
        onStopOrDispose { if (history) finished.hideHistory() }
    }
    val merged = remember(connection) { connection.actions }.merged
    OnLeave(merged, merged::cancel)
}

/**
 * The home screen: what there is to do and what was done on every connected server. [opened] and
 * [openedEpic]: what is open beside it. [onNew] may name a server.
 */
@Composable
fun HerdScreen(
    connections: List<ServerConnection>,
    model: HerdViewModel,
    notices: @Composable () -> Unit,
    opened: SessionKey?,
    openedEpic: ServerEpic?,
    onOpen: (SessionKey) -> Unit,
    onRecap: (SessionKey) -> Unit,
    onEpic: (ServerEpic) -> Unit,
    onNew: (UUID?) -> Unit,
    onSettings: () -> Unit,
    onRepo: (RepoPlace) -> Unit,
    onSearch: () -> Unit,
) {
    val latest by model.state.collectAsStateWithLifecycle()
    val reads = connections.associateWith { key(it) { it.feed.state.collectAsStateWithLifecycle().value } }
    // While a finger is down nothing moves below it.
    var frozen by remember(connections) { mutableStateOf<Shown?>(null) }
    val shown = frozen ?: Shown(latest, reads)
    val onScreen by rememberUpdatedState(shown)
    val state = shown.state
    val feeds = shown.feeds
    // A session that changes its status is worth a look again.
    val motion = LocalMotionRest.current
    LaunchedEffect(state.tallies) { motion.wake() }
    var pickingRepo by rememberSaveable { mutableStateOf(false) }
    var inMenu by rememberSaveable { mutableStateOf(false) }
    val lens = state.controls.lens
    // Done has the finished sessions and the finished epics.
    var doneEpics by rememberSaveable { mutableStateOf(false) }
    val history = lens == HerdLens.Done && doneEpics
    for (connection in connections) key(connection) { Follow(connection, lens, history) }
    // By server; without an entry the band decides itself.
    var bands by rememberSaveable { mutableStateOf(mapOf<UUID, Boolean>()) }
    var foldedSuccesses by rememberSaveable { mutableStateOf(setOf<UUID>()) }
    val now = System.currentTimeMillis()
    val several = connections.size > 1

    /** Each view has its own repositories, also those without a session. */
    fun repoPaths(connection: ServerConnection): List<String> =
        when {
            lens.ofSessions -> feeds.getValue(connection).herd.let { herd -> herd.sessions.map { it.repoPath } + herd.completedEpics.orEmpty().map { it.repoPath } }
            history -> connection.epics.completed.history.value.map { it.repoPath }
            else -> connection.queues.repoPaths(lens)
        }
    val repos = if (lens.ofSessions) state.repos else HerdPartition.chipsOf(connections.flatMap(::repoPaths))
    val repo = repos.firstOrNull { it.name == state.controls.repo }

    /** Where the picked repository is on that server: empty when none is picked, null when it has none of that name. */
    fun picked(connection: ServerConnection): Set<String>? {
        if (repo == null) return emptySet()
        return repoPaths(connection).filter { HerdPartition.repoName(it) == repo.name }.toSet().ifEmpty { null }
    }
    // What became of an action is said for every server, also for one that has nothing of the repository any more.
    val servers = connections.map { at -> QueueSource(at.profile.id, at.profile.name.takeIf { several }, at.queues, emptySet()) }
    val sources =
        connections.mapNotNull { at ->
            picked(at)?.let { QueueSource(at.profile.id, at.profile.name.takeIf { several }, at.queues, it) }
        }
    val live =
        feeds.entries.associate { (at, feed) ->
            at.profile.id to feed.herd.sessions.filter { it.status != SessionStatus.archived }.map { it.id }.toSet()
        }
    var sorting by rememberSaveable(lens) { mutableStateOf(false) }
    var filtering by rememberSaveable(lens) { mutableStateOf<UUID?>(null) }
    var expanded by rememberSaveable { mutableStateOf(setOf<String>()) }
    val refresh: () -> Unit = {
        for (connection in connections) {
            when {
                lens.ofSessions -> connection.feed.refresh()
                history -> connection.epics.completed.history.read()
                else -> connection.queues.refresh()
            }
            // The queues read them with the rest.
            if (lens.ofSessions || history) connection.queues.owed.read()
        }
    }
    val refreshing =
        when {
            lens.ofSessions -> state.refreshing
            history -> connections.any { it.epics.completed.history.loading }
            else -> connections.any { it.queues.refreshing }
        }
    // The one row whose buttons are uncovered, the one whose actions have a sheet open, and the one whose question has.
    var swiped by rememberSaveable { mutableStateOf<SessionKey?>(null) }
    var acting by rememberSaveable { mutableStateOf<SessionKey?>(null) }
    // With the ask: the sheet must never turn into that of another question.
    var answering by rememberSaveable { mutableStateOf<Pair<SessionKey, String>?>(null) }
    var explanation by remember { mutableStateOf<Explanation?>(null) }
    val list = rememberLazyListState()
    LaunchedEffect(list.isScrollInProgress) { if (list.isScrollInProgress) swiped = null }
    // What becomes of a start is said at the top.
    val sent = model.start.sent
    var seen by rememberSaveable { mutableIntStateOf(sent) }
    LaunchedEffect(sent) {
        if (sent != seen) list.animateScrollToItem(0)
        seen = sent
    }
    // A pull is no gesture for TalkBack.
    val pulls =
        listOf(R.string.commandbar_title to onSearch, R.string.native_detail_refresh to refresh).map { (name, run) ->
            CustomAccessibilityAction(stringResource(name)) {
                run()
                true
            }
        }
    @Composable
    fun Listed(row: HerdRow) {
        val at = row.key
        // It was disconnected a moment ago, and the list doesn't know yet.
        val connection = connections.firstOrNull { it.profile.id == at.server } ?: return
        val session = feeds.getValue(connection).session(at.session)
        val actions = connection.actions.of(at.session, session?.host?.instanceId)
        SessionRow(
            row,
            actions,
            dimmed = !row.origin.live,
            opened = at == opened,
            swiped = swiped == at,
            onSwiped = { open -> if (open) swiped = at else if (swiped == at) swiped = null },
            onRefresh = refresh,
            onExplain = { explanation = it },
            onAction = { action ->
                swiped = null
                if (action == SessionAction.End) acting = at
                actions.choose(action)
            },
            // A mirrored session's path is on another machine.
            onRepo =
                session
                    ?.takeIf { it.host == null }
                    ?.let { session -> { onRepo(RepoPlace.Settings(at.server, session.repoPath)) } },
            onOpen = { onOpen(at) },
        )
    }

    BackHandler(lens != HerdLens.All) { model.pick(HerdLens.All) }
    val openLink = rememberLinkOpener()
    val cases =
        state.needs?.rows.orEmpty().mapNotNull { row ->
            val at = row.row.key
            val connection = connections.firstOrNull { it.profile.id == at.server } ?: return@mapNotNull null
            val feed = feeds.getValue(connection)
            NeedCase(connection, feed, at, row.need.kind, repairs(connection, feed.session(at.session)))
        }
    for (row in state.needs?.rows.orEmpty()) {
        val at = row.row.key
        val case = cases.firstOrNull { it.at == at } ?: continue
        key(at) { HoldNeed(case, at in latest.controls.held, answering?.first == at, { model.hold(at, row.need.kind) }) { model.release(at) } }
    }
    // One that left the list has nothing more to say here.
    val gone = latest.controls.held.keys - latest.needs?.rows.orEmpty().map { it.row.key }.toSet()
    LaunchedEffect(gone, lens) { if (latest.needs != null) gone.forEach(model::release) }
    val settled = settled(cases.map { it.target })
    Surface(Modifier.fillMaxSize()) {
        Column(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))) {
            HerdStatusLine(state.tallies, connections.map { it.usage })
            Column(Modifier.padding(horizontal = 16.dp)) { notices() }
            // With one server the error screen says the same with more detail.
            if (several || !lens.ofSessions || state.content !is HerdContent.Failed) ServerLines(state, model::dismiss) { server ->
                    connections.firstOrNull { it.profile.id == server }?.feed?.refresh()
                }
            Column(Modifier.padding(horizontal = 16.dp)) {
                for (connection in connections) key(connection) { UsageWarnings(connection.usage, connection.profile.name.takeIf { several }) }
            }
            Box(Modifier.fillMaxWidth().weight(1f).background(if (lens.ofSessions) Palette.Panel else Palette.Bg)) {
            CommandPullBox(refreshing, onSearch, refresh, Modifier.fillMaxSize()) {
                LazyColumn(
                    Modifier.fillMaxSize().whilePressed { down -> frozen = onScreen.takeIf { down } },
                    list,
                    // The last row clears the buttons that float above it.
                    contentPadding = if (lens.ofSessions) PaddingValues(bottom = 80.dp) else PaddingValues(12.dp, 12.dp, 12.dp, 80.dp),
                    verticalArrangement = Arrangement.spacedBy(if (lens.ofSessions) 0.dp else 8.dp),
                ) {
                    val inset = if (lens.ofSessions) InsetRows(this) else this
                    if (lens != HerdLens.All) inset.item("title") { ViewTitle(lens, pulls) { model.pick(HerdLens.All) } }
                    val filters = state.controls
                    if (repo != null || (lens.ofSessions && filters.filtering))
                        inset.item("filters") {
                            ActiveFilters(
                                repo?.name,
                                filters.status.takeIf { lens.ofSessions },
                                filters.origin.takeIf { lens.ofSessions },
                                onRepo = { model.pick(repo = null) },
                                onStatus = model::clearStatus,
                                onOrigin = { model.pickOrigin(null) },
                            )
                        }
                    if (lens == HerdLens.Done) item("done kind") { DoneKinds(doneEpics) { doneEpics = it } }
                    val origins =
                        when {
                            // The menu has those of the herd.
                            lens.ofSessions -> null
                            lens == HerdLens.Done && !history ->
                                SessionOrigin.counts(connections.flatMap { at -> picked(at)?.let { DoneRules.finished(at.queues.finished.value, it, null) }.orEmpty() })
                            else -> null
                        }
                    if (origins != null && SessionOrigin.offered(state.controls.origin, origins))
                        item("origins") { OriginChips(origins, state.controls.origin, model::pickOrigin) }
                    state.needs?.let { needs ->
                        item("needs", contentType = "heading") { NeedsHeading(needs, pulls, model::clearFilters) }
                        items(needs.rows, key = { it.row.key }, contentType = { it.need.kind }) { row ->
                            val at = row.row.key
                            val case = cases.firstOrNull { it.at == at } ?: return@items
                            var menu by rememberSaveable { mutableStateOf(false) }
                            val onAction = { action: SessionAction ->
                                if (action == SessionAction.End) acting = at
                                case.actions.choose(action)
                            }
                            val settings = case.session?.takeIf { it.host == null }?.let { session -> { onRepo(RepoPlace.Settings(at.server, session.repoPath)) } }
                            val offers = row.row.actions.isNotEmpty() || settings != null
                            val taps =
                                NeedTaps(
                                    onHold = { model.hold(at, row.need.kind) },
                                    onOpen = { if (swiped == at) swiped = null else onOpen(at) },
                                    onSheet = { case.answer?.ask?.let { answering = at to it.toolUseId } },
                                    onMerge = {
                                        acting = at
                                        case.actions.merge.ask()
                                    },
                                    onBrowser = { openLink(case.connection.webAddress(at.session)) },
                                    onMenu = { menu = offers },
                                    more = rowActions(row.row, onAction, { explanation = it }, settings, refresh),
                                )
                            SwipeRow(
                                swiped == at,
                                { open -> if (open) swiped = at else if (swiped == at) swiped = null },
                                enabled = row.row.actions.isNotEmpty(),
                                actions = {
                                    SwipeActions(row.row) {
                                        swiped = null
                                        onAction(it)
                                    }
                                },
                            ) {
                                NeedView(row, case, opened = at == opened, settled, taps)
                                QuickMenu(row.row, menu && offers, { menu = false }, settings, onAction)
                            }
                        }
                    }
                    val sections = (state.content as? HerdContent.Sections)?.sections.orEmpty()
                    val working = sections.filterIsInstance<HerdSection.Working>()
                    val rows = @Composable { row: HerdRow -> Listed(row) }
                    sections(working, state, {}, { null }, {}, {}, { explanation = it }, rows)
                    for (connection in connections) {
                        val server = connection.profile.id
                        val paths = picked(connection) ?: continue
                        val feed = feeds.getValue(connection)
                        val open = { id: String -> onOpen(SessionKey(server, id)) }
                        with(ServerRows(inset, server)) {
                            if (lens != HerdLens.Done && lens != HerdLens.Open)
                                landingBand(
                                    LandingRows(
                                        connection.epics.completed,
                                        feed,
                                        paths,
                                        now,
                                        bands[server],
                                        { bands = bands + (server to it) },
                                        succeededFolded = server in foldedSuccesses,
                                        onFoldSucceeded = { foldedSuccesses = if (it) foldedSuccesses + server else foldedSuccesses - server },
                                        onExplain = { explanation = it },
                                        open,
                                    ),
                                    connection.profile.name.takeIf { several },
                                )
                            when (lens) {
                                HerdLens.Done ->
                                    if (history) {
                                        if (several) item("name") { Title(connection.profile.name) }
                                        epicHistory(connection.epics.completed, repo?.name, paths, feed.live, now)
                                    }
                                HerdLens.Next,
                                HerdLens.Open -> Unit
                                HerdLens.All,
                                HerdLens.Ready -> {
                                    if (lens == HerdLens.All)
                                        waitingTasks(
                                            connection.waiting,
                                            state.waiting[server].orEmpty(),
                                            connection.profile.name.takeIf { several },
                                            feed.live,
                                        ) {
                                            explanation = it
                                        }
                                    connection.actions.merged.let { merged ->
                                        merged.feedback?.let { item("clear merged outcome") { FeedbackLine(it, { merged.feedback = null }, Palette.Ink) } }
                                    }
                                }
                            }
                        }
                    }
                    when {
                        lens == HerdLens.Next ->
                            nextView(
                                servers,
                                sources,
                                NextPicks(
                                    repo?.name,
                                    state.controls.layout.nextSort,
                                    expanded,
                                    onExpand = { expanded = if (it in expanded) expanded - it else expanded + it },
                                    onSort = { sorting = true },
                                    onFilter = { filtering = it },
                                    onOpenSession = onOpen,
                                ),
                            )
                        lens == HerdLens.Open -> openView(servers, sources, { live.getValue(it) }, repo?.name, now, onOpen)
                        lens == HerdLens.Done && !history -> doneView(servers, sources, repo?.name, state.controls.origin, now, onRecap)
                    }
                    if (!lens.ofSessions) return@LazyColumn
                    val clear: @Composable () -> Unit = {
                        // A server ends only its own sessions.
                        for ((server, sessions) in state.merged.groupBy { it.server }) {
                            val connection = connections.firstOrNull { it.profile.id == server } ?: continue
                            val merged = connection.actions.merged
                            ClearMergedButton(state, server, merged.busy) { merged.ask(sessions.map { it.session }) }
                        }
                    }
                    if (state.controls.layout.byRepo && state.merged.isNotEmpty()) inset.item("clear merged") { clear() }
                    content(state, sections - working.toSet(), refresh, clear, {
                        connections.firstOrNull { at -> at.profile.id == it }?.let { EpicRows(it, openedEpic, model::unfold, onEpic, onOpen) }
                    }, onToggle = { section ->
                        when (section) {
                            is HerdSection.Stage -> model.toggle(section.stage)
                            is HerdSection.Working -> Unit
                            is HerdSection.Epic -> model.toggle(section.epic)
                            is HerdSection.Repo -> model.toggleRepo(section.name)
                        }
                    }, onCount = model::count, onExplain = { explanation = it }, card = rows)
                    inset.items(state.settles, key = { "settle ${it.key}" }) { PendingSettleRow(it) { explanation = it } }
                }
            }
            HerdActions(onSearch, { onNew(null) }, Modifier.align(Alignment.BottomEnd).padding(16.dp))
            }
            if (lens == HerdLens.Next) BatchBar(model.start, BatchStart.selected(sources))
            HerdBottomBar(lens, connections.sumOf { it.queues.readyPrs }, model::pick, { pickingRepo = true }) { inMenu = true }
        }
    }
    explanation?.let { ExplanationSheet(it) { explanation = null } }
    if (inMenu) {
        fun leading(run: () -> Unit) {
            inMenu = false
            run()
        }
        HerdMenuSheet(
            latest,
            connections,
            repo?.name,
            onStatus = { leading { model.tally(it) } },
            onOrigin = { leading { model.pickOrigin(it) } },
            onLens = { leading { model.pick(it) } },
            onSettings = { leading(onSettings) },
            onDismiss = { inMenu = false },
        )
    }
    if (pickingRepo)
        RepoFilterSheet(
            repos,
            repo?.name,
            state.searchable.filter { it.needsYou }.groupingBy { it.repo }.eachCount(),
            connections,
            state.controls.layout.byRepo.takeIf { lens.ofSessions },
            onLayout = {
                model.groupByRepo(it)
                pickingRepo = false
            },
            onSettings = {
                pickingRepo = false
                onRepo(it)
            },
            onPick = {
                model.pick(it)
                pickingRepo = false
            },
            onDismiss = { pickingRepo = false },
        )
    if (sorting)
        UpNextSortSheet(
            state.controls.layout.nextSort,
            onPick = {
                model.sortNext(it)
                sorting = false
            },
            onDismiss = { sorting = false },
        )
    for (connection in connections)
        key(connection) {
            val server = connection.profile.id
            val queues = connection.queues
            val merged = connection.actions.merged
            if (filtering == server) queues.filter?.let { UpNextFilterSheet(queues, it, connection.repos.list) { filtering = null } }
            val propose = taskProposal(connection) {
                queues.issue.close()
                queues.pullRequest.close()
                onNew(server)
            }
            LaunchedEffect(queues.onward) {
                val way = queues.onward ?: return@LaunchedEffect
                queues.wentOn()
                when (way) {
                    is OwedWay.NewTask -> propose(way.draft)
                    is OwedWay.Finished -> onRecap(SessionKey(server, way.session))
                }
            }
            if (lens == HerdLens.Next) UpNextSheets(queues, model.start, connection.steers, connection.repos.list, propose)
            merged.question?.let {
                ClearMergedDialog(it, !merged.busy && state.freshness(server) == Freshness.Live, merged::confirm, merged::cancel)
            }
        }
    if (lens == HerdLens.Next) StartSheets(model.start)
    // Here and not in the row, which leaves the screen when the list moves.
    answering?.let { (at, toolUseId) ->
        val case = cases.firstOrNull { it.at == at }
        val ask = case?.prompts?.questions?.stillOpen(case.block.requests(), toolUseId)
        // Answered elsewhere, or gone: there is nothing left to ask.
        if (case == null || ask == null) return@let LaunchedEffect(at, toolUseId) { answering = null }
        val flow = case.prompts.questions
        AskSheet(
            flow.form(ask),
            flow.warning(ask),
            { openLink(case.connection.webAddress(at.session)) },
            case.reachable,
            onSubmit = {
                answering = null
                case.prompts.scope.launch { flow.submit(ask) }
            },
            onDismiss = { answering = null },
        )
    }
    acting?.let { at ->
        // The session beside the list shows its sheets itself.
        if (at == opened) return@let
        val connection = connections.firstOrNull { it.profile.id == at.server } ?: return@let
        val feed = reads.getValue(connection)
        val session = feed.session(at.session) ?: return@let
        val actions = connection.actions.of(at.session, session.host?.instanceId)
        OnLeave(actions, actions::leave)
        ActionSheets(actions, session, PrSituation.of(feed, at.session, System.currentTimeMillis())?.let(actions::ruled))
    }
}

/** Says which servers aren't live. With several, each outage can be closed; the next one is said again. */
@Composable
private fun ServerLines(state: HerdUiState, onDismiss: (UUID) -> Unit, onRetry: (UUID) -> Unit) {
    for (line in state.servers)
        key(line.server) {
            if (line.incomplete)
                Notice(listOfNotNull(line.name.takeIf { state.several }, stringResource(R.string.android_details_missing)).joinToString(": "))
            if (line.setupPending)
                Column(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp), horizontalAlignment = Alignment.End) {
                    Notice(listOfNotNull(line.name.takeIf { state.several }, stringResource(R.string.native_ios_first_run)).joinToString(": "))
                    TextButton({ onRetry(line.server) }, enabled = !state.refreshing) { Text(stringResource(R.string.common_retry), color = Palette.Ink) }
                }
            if (!state.several) ConnectionLine(line.name, line.freshness)
            else if (line.freshness != Freshness.Live && !line.dismissed) ServerOutage(line) { onDismiss(line.server) }
        }
}

@Composable
private fun ServerOutage(line: ServerLine, onDismiss: () -> Unit) {
    // One that hangs doesn't say so.
    val late by
        produceState(false, line.freshness == Freshness.Connecting) {
            value = false
            delay(UNAVAILABLE_AFTER_MS)
            value = true
        }
    if (line.freshness == Freshness.Connecting && !late) {
        Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) {
            StatusLine("${line.name}: ${stringResource(R.string.native_ios_connecting)}", Palette.Muted)
        }
        return
    }
    val since = (line.freshness as? Freshness.Offline)?.since?.let { asOf(LocalContext.current, it) }
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            StatusLine(
                listOfNotNull(
                        stringResource(R.string.native_ios_server_unavailable, line.name),
                        since?.let { stringResource(R.string.native_ios_reconnect_not_live_at, it) },
                    )
                    .joinToString(" · "),
                Palette.RedText,
            )
        }
        TextButton(onDismiss) { Text(stringResource(R.string.owed_dismiss), color = Palette.Ink) }
    }
}

/** As `IOSServerHub.swift`. */
private const val UNAVAILABLE_AFTER_MS = 8_000L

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
private fun ClearMergedButton(state: HerdUiState, server: UUID, busy: Boolean, onClick: () -> Unit) {
    val what = stringResource(R.string.herd_clear_merged_title)
    val name = stringResource(R.string.herd_clear_merged_action)
    // Without the heading above it, and without a filter, it has to say what it is about.
    val at = state.servers.firstOrNull { it.server == server }
    val scoped = state.controls.layout.byRepo && state.controls.repo == null
    TextButton(
        onClick,
        enabled = !busy && at?.freshness == Freshness.Live,
        colors = ButtonDefaults.textButtonColors(contentColor = Palette.Ink),
    ) {
        Text(
            listOfNotNull(at?.name.takeIf { state.several }, stringResource(R.string.herd_repo_actions_scope).takeIf { scoped }, name).joinToString(" · "),
            Modifier.semantics { contentDescription = listOfNotNull(what, at?.name.takeIf { state.several }).joinToString(" · ") },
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
    opened: Boolean,
    swiped: Boolean,
    onSwiped: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onExplain: (Explanation) -> Unit,
    onAction: (SessionAction) -> Unit,
    onRepo: (() -> Unit)?,
    onOpen: () -> Unit,
) {
    var menu by rememberSaveable { mutableStateOf(false) }
    val offers = row.actions.isNotEmpty() || onRepo != null
    Column {
        SwipeRow(swiped, onSwiped, enabled = row.actions.isNotEmpty(), actions = { SwipeActions(row, onAction) }) {
            SessionCardView(
                row,
                // Still readable, but visibly not current.
                Modifier.alpha(if (dimmed) 0.8f else 1f),
                opened,
                onRefresh,
                onAction,
                onLongPress = { menu = offers },
                onExplain,
                onRepo,
                onOpen = { if (swiped) onSwiped(false) else onOpen() },
            )
            QuickMenu(row, menu && offers, { menu = false }, onRepo, onAction)
        }
        // The session beside the list says it itself.
        if (!opened) ActionOutcome(actions, Modifier.padding(horizontal = 16.dp), alert = Palette.Ink)
    }
}

@Composable
fun Notice(text: String) =
    Column(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) { Warning(text) }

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
        StatusLine(text, if (freshness is Freshness.Offline) Palette.RedText else Palette.Muted)
    }
}

/** The time, with the date unless it was today. */
fun asOf(context: Context, time: Long): String {
    val date = if (DateUtils.isToday(time)) 0 else DateUtils.FORMAT_SHOW_DATE
    return DateUtils.formatDateTime(context, time, DateUtils.FORMAT_SHOW_TIME or date)
}

/** The name of a view that has no tab of its own, and the way back. */
@Composable
private fun ViewTitle(lens: HerdLens, actions: List<CustomAccessibilityAction>, onBack: () -> Unit) =
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
        Text(
            stringResource(if (lens == HerdLens.Done) R.string.gearmenu_done_lens else lens.label),
            Modifier.semantics {
                heading()
                customActions = actions
            },
            color = Palette.Bright,
            fontSize = 15.sp,
            fontWeight = FontWeight.SemiBold,
        )
        if (lens != HerdLens.Next) TextButton(onBack) { Text(stringResource(R.string.wrapped_home), color = Palette.Ink) }
    }

/** What keeps sessions out of the list. A tap on one ends it. */
@Composable
private fun ActiveFilters(repo: String?, status: HerdStatus?, origin: SessionOrigin?, onRepo: () -> Unit, onStatus: () -> Unit, onOrigin: () -> Unit) =
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        val end = stringResource(R.string.topbar_tally_clear_title)

        @Composable fun Filter(name: String, onClick: () -> Unit) = Pick("$name ✕", true, "$name: $end", onClick = onClick)
        repo?.let { Filter(it, onRepo) }
        status?.let { Filter(stringResource(it.label), onStatus) }
        origin?.let { Filter(stringResource(it.label), onOrigin) }
    }

/** Tells [onPress] when the first finger goes down and when the last one is up again. It takes nothing from who is below. */
@Composable
private fun Modifier.whilePressed(onPress: (Boolean) -> Unit): Modifier {
    // The gesture outlives the screen's state, which starts over when the connections change.
    val press by rememberUpdatedState(onPress)
    return pointerInput(Unit) {
        awaitEachGesture {
            try {
                awaitFirstDown(requireUnconsumed = false, PointerEventPass.Initial)
                press(true)
                do {
                    val event = awaitPointerEvent(PointerEventPass.Initial)
                } while (event.changes.any { it.pressed })
            } finally {
                press(false)
            }
        }
    }
}

/** [count] in words, or why there is none. */
@Composable
fun owedText(count: Int?, queues: List<ServerQueues>): String {
    if (count != null) return stringResource(R.string.native_ios_open_items_count, count.toString())
    val problem = queues.firstNotNullOfOrNull { it.owed.problem } ?: return stringResource(R.string.common_loading)
    return messageText(message(problem))
}

/** [description] has to say [count] too. */
@Composable
fun Pick(
    text: String,
    selected: Boolean,
    description: String,
    enabled: Boolean = true,
    count: Int? = null,
    onClick: () -> Unit,
) =
    FilterChip(
        selected = selected,
        onClick = onClick,
        enabled = enabled,
        label = { Text(text, Modifier.semantics { contentDescription = description }) },
        trailingIcon =
            count?.let {
                { Text("$it", Modifier.clearAndSetSemantics {}, color = Palette.Green, style = MaterialTheme.typography.labelMedium) }
            },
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
    sections: List<HerdSection>,
    onRefresh: () -> Unit,
    clearMerged: @Composable () -> Unit,
    epicsOf: (UUID) -> EpicRows?,
    onToggle: (HerdSection) -> Unit,
    onCount: (HerdStatus) -> Unit,
    onExplain: (Explanation) -> Unit,
    card: @Composable (HerdRow) -> Unit,
) {
    when (val content = state.content) {
        HerdContent.Loading ->
            item("loading") { Loading() }
        is HerdContent.Failed ->
            item("failed") {
                Failure(content.problem, Modifier.padding(16.dp), retry = onRefresh.takeUnless { state.refreshing })
            }
        is HerdContent.Empty ->
            item("empty") { Text(text(content.why), Modifier.padding(16.dp, 24.dp), color = Palette.Muted) }
        is HerdContent.Sections -> sections(sections, state, clearMerged, epicsOf, onToggle, onCount, onExplain, card)
    }
}

private fun LazyListScope.sections(
    sections: List<HerdSection>,
    state: HerdUiState,
    clearMerged: @Composable () -> Unit,
    epicsOf: (UUID) -> EpicRows?,
    onToggle: (HerdSection) -> Unit,
    onCount: (HerdStatus) -> Unit,
    onExplain: (Explanation) -> Unit,
    card: @Composable (HerdRow) -> Unit,
) {
    for (section in sections) {
        if (section is HerdSection.Epic) {
            epicsOf(section.server)?.let { epics -> epicSection(section, epics, { onToggle(section) }, card) }
            continue
        }
        val key =
            when (section) {
                is HerdSection.Stage -> "stage ${section.stage}"
                is HerdSection.Working -> "working"
                is HerdSection.Repo -> "repo ${section.name}"
                is HerdSection.Epic -> continue
            }
        item(key, contentType = "heading") {
            val help = if (section is HerdSection.Working) HerdStage.Active.help else (section as? HerdSection.Stage)?.stage?.help
            val title = if (section is HerdSection.Working) section.heading else (section as? HerdSection.Stage)?.heading
            Column(Modifier.fillMaxWidth().background(Palette.Panel2)) {
                HorizontalDivider(color = Palette.LineBright)
                if (help != null && title != null)
                    Explained(Explanation(title, words(help)), onExplain) { SectionHeading(section, Modifier.weight(1f)) { onToggle(section) } }
                else if (section is HerdSection.Repo)
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
                        SectionHeading(section, Modifier.widthIn(min = 48.dp)) { onToggle(section) }
                        RepoCounts(section, state.controls.status, onCount)
                    }
                else SectionHeading(section, Modifier.fillMaxWidth()) { onToggle(section) }
                if ((section as? HerdSection.Stage)?.stage == HerdStage.Merged) clearMerged()
                HorizontalDivider(color = Palette.Line)
            }
        }
        if (!section.collapsed)
            items(section.rows, key = { it.key }, contentType = { if (it.brief) "line" else "card" }) { card(it) }
    }
}

@Composable
private fun SectionHeading(section: HerdSection, modifier: Modifier, onToggle: () -> Unit) {
    val title =
        when (section) {
            is HerdSection.Stage -> section.heading?.let { text(it) } ?: return
            is HerdSection.Working -> text(section.heading)
            is HerdSection.Repo -> section.name
            is HerdSection.Epic -> return
        }
    val expanded =
        stringResource(if (section.collapsed) R.string.native_ios_group_collapsed else R.string.native_ios_group_expanded)
    // All its sessions may be with their epics.
    val folds = section.rows.isNotEmpty() && section !is HerdSection.Working
    Column(
        modifier
            .clickable(enabled = folds, onClick = onToggle)
            .semantics(mergeDescendants = true) {
                heading()
                if (folds) stateDescription = expanded
            }
            .heightIn(min = 48.dp)
            .padding(horizontal = 16.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.Center,
    ) {
        Text(
            if (folds) "${if (section.collapsed) "▸" else "▾"} $title" else title,
            Modifier.semantics { contentDescription = title },
            color = Palette.Ink,
            fontFamily = if (section is HerdSection.Repo) Mono else null,
            fontSize = 12.sp,
            fontWeight = FontWeight.Medium,
        )
        if (section is HerdSection.Repo && section.above > 0) Label(stringResource(R.string.herd_repo_in_groups_above, section.above.toString()))
    }
}

@Composable
private fun RepoCounts(section: HerdSection.Repo, picked: HerdStatus?, onPick: (HerdStatus) -> Unit) =
    FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        for (status in HerdStatus.entries) {
            val count = section.counts[status] ?: continue
            StatusCount(status, count, status == picked, section.name) { onPick(status) }
        }
    }
