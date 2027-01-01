package run.shepherd.android.ui

import android.content.SharedPreferences
import androidx.core.content.edit
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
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
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import run.shepherd.android.R
import run.shepherd.android.actions.ActionRules
import run.shepherd.android.actions.ActionSituation
import run.shepherd.android.actions.SessionAction
import run.shepherd.android.epics.EpicChain
import run.shepherd.android.epics.EpicEntry
import run.shepherd.android.epics.EpicGroup
import run.shepherd.android.epics.EpicGroups
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.EpicText
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.HerdStage
import run.shepherd.android.herd.HerdStatus
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.herd.SessionBadges
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.queues.UpNextSort
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerConnection
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.Servers

/** How the operator arranged one server's list. Survives a restart. */
data class HerdLayout(
    val byRepo: Boolean = false,
    val collapsedRepos: Set<String> = emptySet(),
    val nextSort: UpNextSort = UpNextSort.Newest,
)

interface HerdLayoutStore {
    fun load(server: UUID): HerdLayout

    fun save(server: UUID, layout: HerdLayout)
}

class SavedHerdLayouts(private val preferences: SharedPreferences) : HerdLayoutStore {
    override fun load(server: UUID) =
        HerdLayout(
            preferences.getBoolean("$server.byRepo", false),
            preferences.getStringSet("$server.collapsedRepos", null).orEmpty().toSet(),
            UpNextSort.of(preferences.getString("$server.nextSort", null)),
        )

    override fun save(server: UUID, layout: HerdLayout) =
        preferences.edit {
            putBoolean("$server.byRepo", layout.byRepo)
            putStringSet("$server.collapsedRepos", layout.collapsedRepos)
            putString("$server.nextSort", layout.nextSort.stored)
        }
}

/** What the operator chose to see. Everything but [layout] starts over with the app. */
data class HerdControls(
    val layout: HerdLayout = HerdLayout(),
    val lens: HerdLens = HerdLens.All,
    val repo: String? = null,
    val collapsedStages: Set<HerdStage> = emptySet(),
    val collapsedEpics: Set<EpicKey> = emptySet(),
    /** Those whose other steps are shown. */
    val unfoldedEpics: Set<EpicKey> = emptySet(),
)

/** How far the list can be trusted. */
sealed interface Freshness {
    data object Live : Freshness

    data object Connecting : Freshness

    /** [since] is null when the app has never been up to date. */
    data class Offline(val since: Long?) : Freshness
}

data class HerdRow(
    val card: SessionCard,
    val stageTag: Int? = null,
    /** Its place in its epic. */
    val chain: EpicChain? = null,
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

data class HerdUiState(
    val controls: HerdControls = HerdControls(),
    val repos: List<RepoChip> = emptyList(),
    val content: HerdContent = HerdContent.Loading,
    val freshness: Freshness = Freshness.Connecting,
    val incomplete: Boolean = false,
    val refreshing: Boolean = false,
    /** The merged ones among the sessions shown, without those of an epic. */
    val merged: List<String> = emptyList(),
)

fun freshness(feed: FeedState): Freshness =
    when {
        feed.live -> Freshness.Live
        feed.problem != null -> Freshness.Offline(feed.lastContact)
        else -> Freshness.Connecting
    }

fun herdUiState(
    feed: FeedState,
    controls: HerdControls,
    now: Long,
    epics: Map<EpicKey, EpicEntry> = emptyMap(),
): HerdUiState {
    val herd = feed.herd
    val repos = HerdPartition.repoChips(herd.sessions)
    // A repository whose last session ended no longer filters anything.
    val repo = repos.firstOrNull { it.name == controls.repo }
    val stages = herd.sessions.associate { it.id to herd.stage(it, now) }
    val shown =
        HerdPartition.shown(
            HerdPartition.filter(herd.sessions, repo?.paths.orEmpty()),
            controls.lens,
            herd.workingBlocked,
            { stages.getValue(it.id) },
            { herd.inReview(it.id) },
        )
    val epicGroups =
        EpicGroups.of(shown, herd, epics, controls.lens == HerdLens.All, repo?.paths.orEmpty()) { stages.getValue(it.id) }
    val members = epicGroups.flatMap { group -> group.sessions.map { it.id } }.toSet()
    val groups = HerdPartition.groups(shown.filter { it.id !in members }) { stages.getValue(it.id) }
    val showCli = SessionBadges.showsCli(shown)
    val rows =
        shown.associate {
            val offered = ActionSituation.of(feed, it.id, now)?.let(ActionRules::quick).orEmpty()
            it.id to HerdRow(SessionCard.of(it, herd, showCli, now), actions = offered)
        }
    val epicSections =
        epicGroups.map { group ->
            HerdSection.Epic(
                group,
                group.digest?.let { EpicText.clock(it.epic, now) },
                group.sessions.map { session ->
                    val child = group.digest?.child(session.id, session.issueNumber)
                    rows.getValue(session.id).copy(chain = child?.let { group.digest.chain(it.number) })
                },
                group.key in controls.collapsedEpics,
                group.key in controls.unfoldedEpics,
            )
        }
    val content =
        when {
            !feed.loaded -> feed.problem?.let { HerdContent.Failed(it) } ?: HerdContent.Loading
            shown.isEmpty() && epicGroups.isEmpty() ->
                HerdContent.Empty(
                    when {
                        repo != null -> words(R.string.herd_repo_filter_empty, repo.name)
                        controls.lens == HerdLens.Ready -> words(R.string.herd_ready_empty)
                        else -> words(R.string.native_sidebar_empty)
                    }
                )
            controls.layout.byRepo ->
                HerdContent.Sections(
                    epicSections +
                        // The heading counts a repository's epics too.
                        HerdPartition.repoSections(HerdPartition.groups(shown) { stages.getValue(it.id) }, herd.workingBlocked)
                            .map { section ->
                                HerdSection.Repo(
                                    section.name,
                                    section.counts,
                                    section.rows
                                        .filter { it.session.id !in members }
                                        .map { rows.getValue(it.session.id).copy(stageTag = it.stageTag) },
                                    section.name in controls.layout.collapsedRepos,
                                )
                            }
                            .filter { it.rows.isNotEmpty() }
                )
            else ->
                HerdContent.Sections(
                    epicSections + groups.map { group ->
                        val heading = HerdPartition.heading(group, herd.git)
                        HerdSection.Stage(
                            group.stage,
                            heading,
                            group.sessions.map { rows.getValue(it.id) },
                            heading != null && group.stage in controls.collapsedStages,
                        )
                    }
                )
        }
    return HerdUiState(
        // The other views have repositories of their own.
        controls = if (controls.lens.ofSessions) controls.copy(repo = repo?.name) else controls,
        repos = repos,
        content = content,
        freshness = freshness(feed),
        incomplete = feed.loaded && feed.incomplete,
        refreshing = feed.refreshing,
        merged = groups.filter { it.stage == HerdStage.Merged }.flatMap { group -> group.sessions.map { it.id } },
    )
}

@OptIn(ExperimentalCoroutinesApi::class)
class HerdViewModel(
    servers: Servers,
    private val layouts: HerdLayoutStore,
    dispatcher: CoroutineDispatcher = Dispatchers.Default,
    private val now: () -> Long = System::currentTimeMillis,
) : ViewModel() {
    private val controls = MutableStateFlow(HerdControls())
    private val connection = servers.state.map { it.connections.firstOrNull() }.distinctUntilChanged()

    val state: StateFlow<HerdUiState> =
        connection
            .flatMapLatest { it?.let(::follow) ?: emptyFlow() }
            .flowOn(dispatcher)
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5_000), HerdUiState())

    private fun follow(connection: ServerConnection): Flow<HerdUiState> {
        controls.update { it.copy(layout = layouts.load(connection.profile.id)) }
        return combine(connection.feed.state, connection.epics.directory.entries, controls, ticks()) { feed, epics, controls, _ ->
            herdUiState(feed, controls, now(), epics)
        }
    }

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

    fun toggle(stage: HerdStage) = controls.update { it.copy(collapsedStages = it.collapsedStages.toggled(stage)) }

    fun toggle(epic: EpicKey) = controls.update { it.copy(collapsedEpics = it.collapsedEpics.toggled(epic)) }

    /** Shows or hides the steps of [epic] that have no session. */
    fun unfold(epic: EpicKey) = controls.update { it.copy(unfoldedEpics = it.unfoldedEpics.toggled(epic)) }

    fun groupByRepo(connection: ServerConnection, byRepo: Boolean) = arrange(connection) { it.copy(byRepo = byRepo) }

    fun sortNext(connection: ServerConnection, sort: UpNextSort) = arrange(connection) { it.copy(nextSort = sort) }

    fun toggleRepo(connection: ServerConnection, name: String) =
        arrange(connection) { it.copy(collapsedRepos = it.collapsedRepos.toggled(name)) }

    private fun arrange(connection: ServerConnection, change: (HerdLayout) -> HerdLayout) {
        controls.update { it.copy(layout = change(it.layout)) }
        layouts.save(connection.profile.id, controls.value.layout)
    }

    private fun <T> Set<T>.toggled(item: T): Set<T> = if (item in this) this - item else this + item

    private companion object {
        const val TICK_MS = 20_000L
    }
}
