package run.shepherd.android.ui

import android.content.SharedPreferences
import androidx.core.content.edit
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import java.io.Serializable
import java.util.UUID
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.onStart
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.commands.CommandPinSources
import run.shepherd.android.commands.CommandSession
import run.shepherd.android.epics.EpicChain
import run.shepherd.android.epics.EpicGroup
import run.shepherd.android.epics.EpicGroups
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.EpicText
import run.shepherd.android.epics.IntegratedNote
import run.shepherd.android.epics.PendingSettle
import run.shepherd.android.herd.HerdGroup
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.IntegratedNotes
import run.shepherd.android.herd.Listed
import run.shepherd.android.herd.MergedHerd
import run.shepherd.android.herd.NaturalOrder
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.herd.RepoRow
import run.shepherd.android.herd.SessionBadges
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.queues.UpNextSort
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.Servers

/** How the operator arranged the list, and where the last task went. Survives a restart. */
data class HerdLayout(
    val byRepo: Boolean = false,
    val collapsedRepos: Set<String> = emptySet(),
    val nextSort: UpNextSort = UpNextSort.Newest,
    val taskServer: UUID? = null,
)

interface HerdLayoutStore {
    /** [first]: the server whose layout counts when the app kept one for each, as older versions did. */
    fun load(first: UUID?): HerdLayout

    fun save(layout: HerdLayout)
}

class SavedHerdLayouts(private val preferences: SharedPreferences) : HerdLayoutStore {
    override fun load(first: UUID?): HerdLayout {
        val of = if ("byRepo" in preferences || first == null) "" else "$first."
        return HerdLayout(
            preferences.getBoolean("${of}byRepo", false),
            preferences.getStringSet("${of}collapsedRepos", null).orEmpty().toSet(),
            UpNextSort.of(preferences.getString("${of}nextSort", null)),
            preferences.getString("taskServer", null)?.let(UUID::fromString),
        )
    }

    override fun save(layout: HerdLayout) =
        preferences.edit {
            putBoolean("byRepo", layout.byRepo)
            putStringSet("collapsedRepos", layout.collapsedRepos)
            putString("nextSort", layout.nextSort.stored)
            putString("taskServer", layout.taskServer?.toString())
        }
}

/** An epic belongs to a repository of one server. */
data class ServerEpic(val server: UUID, val key: EpicKey) : Serializable

/** What the operator chose to see. Everything but [layout] starts over with the app. */
data class HerdControls(
    val layout: HerdLayout = HerdLayout(),
    val lens: HerdLens = HerdLens.All,
    val repo: String? = null,
    val collapsedStages: Set<HerdStage> = emptySet(),
    val collapsedEpics: Set<ServerEpic> = emptySet(),
    /** Those whose other steps are shown. */
    val unfoldedEpics: Set<ServerEpic> = emptySet(),
    /** The servers whose outage the operator has taken note of. The next one is said again. */
    val dismissed: Set<UUID> = emptySet(),
) {
    /** The command bar takes its repositories from all sessions, and only [HerdLens.All] shows them all. */
    fun showing(repo: String): HerdControls = copy(repo = repo, lens = HerdLens.All)
}

/** How far the list can be trusted. */
sealed interface Freshness {
    data object Live : Freshness

    data object Connecting : Freshness

    /** [since] is null when the app has never been up to date. */
    data class Offline(val since: Long?) : Freshness
}

/** Where a row comes from, as far as that is worth saying. */
data class RowOrigin(
    /** The server, when there are several. */
    val server: String? = null,
    /** Until when the machine it runs on was in reach, if it isn't. */
    val disconnectedSince: Long? = null,
    /** What is shown is current. */
    val live: Boolean = true,
)

data class HerdRow(
    val key: SessionKey,
    val card: SessionCard,
    val origin: RowOrigin = RowOrigin(),
    val stageTag: Int? = null,
    /** Its place in its epic. */
    val chain: EpicChain? = null,
    /** Its work is in its epic already. */
    val note: IntegratedNote? = null,
    /** What a swipe, a long press and TalkBack offer. */
    val actions: List<SessionAction> = emptyList(),
)

sealed interface HerdSection {
    val rows: List<HerdRow>
    val collapsed: Boolean

    /** Without a [heading] it can't be collapsed. */
    data class Stage(
        val stage: HerdStage,
        val heading: Words?,
        override val rows: List<HerdRow>,
        override val collapsed: Boolean,
    ) : HerdSection

    /** An epic with the sessions of its children. */
    data class Epic(
        val server: UUID,
        val group: EpicGroup,
        /** How long it has been running. */
        val clock: Words?,
        override val rows: List<HerdRow>,
        override val collapsed: Boolean,
        val unfolded: Boolean,
    ) : HerdSection

    data class Repo(
        val name: String,
        val counts: Map<HerdStatus, Int>,
        override val rows: List<HerdRow>,
        override val collapsed: Boolean,
    ) : HerdSection
}

sealed interface HerdContent {
    data object Loading : HerdContent

    data class Failed(val problem: ServerProblem) : HerdContent

    /** There really is nothing to show, and [why]. */
    data class Empty(val why: Words) : HerdContent

    data class Sections(val sections: List<HerdSection>) : HerdContent
}

/** One server above the list. */
data class ServerLine(
    val server: UUID,
    val name: String,
    val freshness: Freshness,
    /** Something that decides about its part of the list was never read. */
    val incomplete: Boolean = false,
    /** Its outage needn't be said. An empty list always says why. */
    val dismissed: Boolean = false,
)

data class HerdUiState(
    val controls: HerdControls = HerdControls(),
    val repos: List<RepoChip> = emptyList(),
    val content: HerdContent = HerdContent.Loading,
    val servers: List<ServerLine> = emptyList(),
    val refreshing: Boolean = false,
    /** The merged ones among the sessions shown, without those of an epic. */
    val merged: List<SessionKey> = emptyList(),
    /** Tasks that wait for a machine, by server. Only among all sessions: they have no repository to filter by. */
    val waiting: Map<UUID, List<RemoteDispatch>> = emptyMap(),
    /** Sessions to be closed on other machines that no row stands for. */
    val settles: List<PendingSettle> = emptyList(),
    /** Every session there is, whatever view and repository are picked: for the command bar. */
    val searchable: List<CommandSession> = emptyList(),
    /** Which pins of the command bar still lead somewhere. */
    val pinSources: CommandPinSources = CommandPinSources(),
) {
    /** There is more than one, so what belongs to one of them has to say so. */
    val several: Boolean
        get() = servers.size > 1

    fun freshness(server: UUID): Freshness = servers.firstOrNull { it.server == server }?.freshness ?: Freshness.Connecting
}

fun freshness(feed: FeedState): Freshness =
    when {
        feed.live -> Freshness.Live
        feed.problem != null -> Freshness.Offline(feed.lastContact)
        else -> Freshness.Connecting
    }

fun herdUiState(sources: List<HerdSource>, controls: HerdControls, now: Long): HerdUiState {
    val merged = MergedHerd(sources, now)
    val own = sources.associateWith(merged::own)
    val mirrored = merged.mirrored()
    val present = (own.values.flatten() + mirrored).filter { it.session.status != SessionStatus.archived }
    val repos = HerdPartition.chipsOf(present.map { it.repo })
    // A repository whose last session ended no longer filters anything.
    val repo = repos.firstOrNull { it.name == controls.repo }
    fun List<Listed>.filtered() = filter { repo == null || it.repo == repo.name }
    val epicSections = mutableListOf<HerdSection.Epic>()
    val shown = mutableListOf<Listed>()
    val members = mutableSetOf<SessionKey>()
    val shownBySource =
        own.mapValues { (source, listed) ->
            val byId = listed.associateBy { it.session.id }
            HerdPartition.shown(
                    listed.filtered().map { it.session },
                    controls.lens,
                    source.feed.herd::shown,
                    { byId.getValue(it.id).stage },
                    { source.feed.herd.inReview(it.id) },
                )
                .map { byId.getValue(it.id) }
        }
    // What a machine passes on doesn't say whose turn it is.
    val shownMirrored = if (controls.lens == HerdLens.All) mirrored.filtered() else emptyList()
    val showCli = SessionBadges.showsCli(shownBySource.values.flatten().map { it.session } + shownMirrored.map { it.session })
    val several = sources.size > 1
    val notes = IntegratedNotes(sources)
    fun row(at: Listed): HerdRow {
        val offered = if (at.machine != null) null else ActionSituation.of(at.source.feed, at.session.id, now)
        return HerdRow(
            at.key,
            SessionCard.of(at.session, at.herd, showCli, now, at.machine?.host?.name),
            RowOrigin(
                at.source.name.takeIf { several },
                at.machine?.takeIf { it.disconnected }?.connection?.since,
                live = at.source.feed.live && at.machine?.disconnected != true,
            ),
            note = notes.of(at),
            actions = offered?.let(ActionRules::quick).orEmpty(),
        )
    }
    for ((source, listed) in shownBySource) {
        shown += listed
        val byId = listed.associateBy { it.session.id }
        // With the path of each of its checkouts there.
        val paths = own.getValue(source).filtered().mapTo(mutableSetOf()) { it.session.repoPath }.takeIf { repo != null }.orEmpty()
        val groups =
            if (repo != null && paths.isEmpty()) emptyList()
            else
                EpicGroups.of(listed.map { it.session }, source.feed.herd, source.epics, controls.lens == HerdLens.All, paths) {
                    byId.getValue(it.id).stage
                }
        for (group in groups) {
            val epic = ServerEpic(source.server, group.key)
            members += group.sessions.map { SessionKey(source.server, it.id) }
            epicSections +=
                HerdSection.Epic(
                    source.server,
                    group,
                    group.digest?.let { EpicText.clock(it.epic, now) },
                    group.sessions.map { session ->
                        val child = group.digest?.child(session.id, session.issueNumber)
                        row(byId.getValue(session.id)).copy(chain = child?.let { group.digest.chain(it.number) })
                    },
                    epic in controls.collapsedEpics,
                    epic in controls.unfoldedEpics,
                )
        }
    }
    shown += shownMirrored
    val stages = shown.filter { it.key !in members }.groupBy { it.stage }
    val waiting =
        if (controls.lens != HerdLens.All || repo != null) emptyMap()
        else sources.associate { it.server to it.feed.herd.dispatches }.filterValues { it.isNotEmpty() }
    val content =
        when {
            sources.none { it.feed.loaded } ->
                sources.map { it.feed.problem }.let { problems ->
                    if (problems.isEmpty() || null in problems) HerdContent.Loading else HerdContent.Failed(problems.first()!!)
                }
            // Another server may have some, so this isn't an empty list. Its own line says what is missing.
            shown.isEmpty() && epicSections.isEmpty() && (waiting.isNotEmpty() || !sources.all { it.feed.loaded }) ->
                HerdContent.Sections(emptyList())
            shown.isEmpty() && epicSections.isEmpty() ->
                HerdContent.Empty(
                    when {
                        repo != null -> words(R.string.herd_repo_filter_empty, repo.name)
                        controls.lens == HerdLens.Ready -> words(R.string.herd_ready_empty)
                        else -> words(R.string.native_sidebar_empty)
                    }
                )
            controls.layout.byRepo -> HerdContent.Sections(epicSections + repoSections(shown, members, controls, ::row))
            else ->
                HerdContent.Sections(
                    epicSections +
                        HerdStage.entries.mapNotNull { stage ->
                            val rows = MergedHerd.inOrder(stages[stage] ?: return@mapNotNull null)
                            val git = rows.mapNotNull { at -> at.herd.git[at.session.id]?.let { at.session.id to it } }.toMap()
                            val heading = HerdPartition.heading(HerdGroup(stage, rows.map { it.session }), git)
                            HerdSection.Stage(stage, heading, rows.map(::row), heading != null && stage in controls.collapsedStages)
                        }
                )
        }
    return HerdUiState(
        // The other views have repositories of their own.
        controls = if (controls.lens.ofSessions) controls.copy(repo = repo?.name) else controls,
        repos = repos,
        content = content,
        servers =
            sources.map {
                ServerLine(it.server, it.name, freshness(it.feed), it.feed.loaded && it.feed.incomplete, shown.isNotEmpty() && it.server in controls.dismissed)
            },
        refreshing = sources.any { it.feed.refreshing },
        // A server ends only its own.
        merged = stages[HerdStage.Merged].orEmpty().filter { it.machine == null }.map { it.key },
        waiting = waiting,
        settles =
            if (controls.lens != HerdLens.All) emptyList()
            else notes.unlisted().filter { repo == null || HerdPartition.repoName(it.repo) == repo.name },
        searchable = present.map(::searchable),
        pinSources =
            CommandPinSources(
                sources
                    .filter { it.feed.live && it.feed.loaded }
                    .associate { source ->
                        val herds = source.feed.machines.values.map { it.herd } + source.feed.herd
                        source.server to herds.flatMap { it.sessions }.map { it.id }.toSet()
                    }
            ),
    )
}

/** Blocked, or stopped on the way with nothing going on (`IOSCommandBarContext.swift`). */
private fun searchable(at: Listed): CommandSession {
    val shown = at.herd.shown(at.session)
    return CommandSession(
        at.key,
        at.session.name,
        at.session.desig,
        at.repo,
        at.session.prompt,
        SessionCard.statusOf(at.session, at.herd),
        needsYou = shown == SessionStatus.blocked || (at.session.autopilotPaused && shown != SessionStatus.running),
        at.session.updatedAt,
    )
}

/** By repository, in the order of the stages. The heading counts the sessions of its epics too. */
private fun repoSections(
    shown: List<Listed>,
    epicMembers: Set<SessionKey>,
    controls: HerdControls,
    row: (Listed) -> HerdRow,
): List<HerdSection.Repo> =
    shown
        .groupBy { it.repo }
        .toSortedMap(NaturalOrder)
        .map { (name, all) ->
            val rows = all.groupBy { it.stage }.toSortedMap().values.flatMap(MergedHerd::inOrder)
            HerdSection.Repo(
                name,
                rows.mapNotNull { it.status }.groupingBy { it }.eachCount(),
                rows
                    .filter { it.key !in epicMembers }
                    .map { row(it).copy(stageTag = RepoRow(it.session, it.stage, it.status).stageTag) },
                name in controls.layout.collapsedRepos,
            )
        }
        .filter { it.rows.isNotEmpty() }

@OptIn(ExperimentalCoroutinesApi::class)
class HerdViewModel(
    private val servers: Servers,
    private val layouts: HerdLayoutStore,
    dispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val now: () -> Long = System::currentTimeMillis,
) : ViewModel() {
    private val controls = MutableStateFlow(HerdControls())
    private val connections = servers.state.filter { it.restored }.map { it.connections }.distinctUntilChanged()

    private var layoutLoaded = false

    val state: StateFlow<HerdUiState> =
        connections
            .onStart {
                servers.state.first { it.restored }
                loadLayout()
            }
            .flatMapLatest(::follow)
            .flowOn(dispatcher)
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), HerdUiState())

    /**
     * Reads the saved layout once, for whoever needs it first: New Task and a restored session come without the
     * list. False while the saved servers aren't read, which older layouts belong to.
     */
    @Synchronized
    private fun loadLayout(): Boolean {
        val known = servers.state.value
        if (!layoutLoaded && known.restored) {
            val saved = layouts.load(known.profiles.firstOrNull()?.id)
            controls.update { it.copy(layout = saved) }
            layoutLoaded = true
        }
        return layoutLoaded
    }

    private fun follow(connections: List<ServerConnection>): Flow<HerdUiState> {
        if (connections.isEmpty()) return flowOf(HerdUiState(controls.value))
        return combine(combine(connections.map(::source)) { it.toList() }, controls, ticks()) { sources, controls, _ ->
            herdUiState(sources, controls, now())
        }
    }

    private fun source(connection: ServerConnection): Flow<HerdSource> =
        combine(connection.feed.state, connection.epics.directory.entries, connection.identity.state, name(connection)) { feed, epics, identity, name ->
            val id = connection.profile.id
            // The next outage is news again.
            if (feed.live && id in controls.value.dismissed) controls.update { it.copy(dismissed = it.dismissed - id) }
            HerdSource(id, name, identity?.instance, feed, epics)
        }

    private fun name(connection: ServerConnection): Flow<String> =
        servers.state
            .map { known -> (known.profiles.firstOrNull { it.id == connection.profile.id } ?: connection.profile).name }
            .distinctUntilChanged()

    /** Ages, activity and merge marks change without a word from the server. */
    private fun ticks(): Flow<Unit> = flow {
        while (true) {
            emit(Unit)
            delay(TICK_MS)
        }
    }

    fun pick(lens: HerdLens) = controls.update { it.copy(lens = lens) }

    /** Null shows every repository. */
    fun pick(repo: String?) = controls.update { it.copy(repo = repo) }

    /** Shows the sessions of the repository [name]. */
    fun find(name: String) = controls.update { it.showing(name) }

    fun toggle(stage: HerdStage) = controls.update { it.copy(collapsedStages = it.collapsedStages.toggled(stage)) }

    fun toggle(epic: ServerEpic) = controls.update { it.copy(collapsedEpics = it.collapsedEpics.toggled(epic)) }

    /** Shows or hides the steps of [epic] that have no session. */
    fun unfold(epic: ServerEpic) = controls.update { it.copy(unfoldedEpics = it.unfoldedEpics.toggled(epic)) }

    /** Stops saying that [server] is out of reach, until it was back. */
    fun dismiss(server: UUID) = controls.update { it.copy(dismissed = it.dismissed + server) }

    fun groupByRepo(byRepo: Boolean) = arrange { it.copy(byRepo = byRepo) }

    fun sortNext(sort: UpNextSort) = arrange { it.copy(nextSort = sort) }

    fun startedOn(server: UUID) = arrange { it.copy(taskServer = server) }

    /** Where a new task goes unless the operator picks another server: where the last one went, else one that answers. */
    fun taskServer(connections: List<ServerConnection>): UUID? {
        loadLayout()
        return (connections.firstOrNull { it.profile.id == controls.value.layout.taskServer }
                ?: connections.firstOrNull { it.feed.state.value.live }
                ?: connections.firstOrNull())
            ?.profile
            ?.id
    }

    fun toggleRepo(name: String) = arrange { it.copy(collapsedRepos = it.collapsedRepos.toggled(name)) }

    private fun arrange(change: (HerdLayout) -> HerdLayout) {
        // Saving over a layout that was never read would lose it.
        if (!loadLayout()) return
        controls.update { it.copy(layout = change(it.layout)) }
        layouts.save(controls.value.layout)
    }

    private fun <T> Set<T>.toggled(item: T): Set<T> = if (item in this) this - item else this + item

    private companion object {
        const val TICK_MS = 20_000L
    }
}
