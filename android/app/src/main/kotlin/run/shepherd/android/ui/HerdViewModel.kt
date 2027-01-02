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
import run.shepherd.android.epics.EpicPlaces
import run.shepherd.android.epics.EpicText
import run.shepherd.android.epics.IntegratedNote
import run.shepherd.android.epics.Joined
import run.shepherd.android.epics.PendingSettle
import run.shepherd.android.epics.repoName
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
import run.shepherd.android.herd.Need
import run.shepherd.android.herd.NeedsYou
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.herd.RepoRow
import run.shepherd.android.herd.SessionBadges
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.SessionOrigin
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.queues.BatchStart
import run.shepherd.android.queues.DoneRules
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

/** An epic belongs to a repository of one server, or of the machine [host] connected to it. */
data class ServerEpic(val server: UUID, val key: EpicKey, val host: String? = null) : Serializable

/** What the operator chose to see. Everything but [layout] starts over with the app. */
data class HerdControls(
    val layout: HerdLayout = HerdLayout(),
    val lens: HerdLens = HerdLens.All,
    val repo: String? = null,
    /** Only these sessions. Counts in the views of running sessions. */
    val status: HerdStatus? = null,
    /** Only these sessions. Counts among the finished ones too. */
    val origin: SessionOrigin? = null,
    val collapsedStages: Set<HerdStage> = setOf(HerdStage.Shelved),
    val collapsedEpics: Set<ServerEpic> = emptySet(),
    /** Those whose other steps are shown. */
    val unfoldedEpics: Set<ServerEpic> = emptySet(),
    /** The servers whose outage the operator has taken note of. The next one is said again. */
    val dismissed: Set<UUID> = emptySet(),
    /** They keep their place among those that need the operator while an answer or a step is under way or has something to say. */
    val held: Map<SessionKey, Need.Kind> = emptyMap(),
) {
    /** Something keeps sessions out of the list. */
    val filtering: Boolean
        get() = repo != null || status != null || origin != null

    /** The command bar takes its repositories from all sessions, and only [HerdLens.All] without a filter shows them all. */
    fun showing(repo: String): HerdControls = copy(repo = repo, lens = HerdLens.All, status = null, origin = null)

    /** After a tap in the header. It counts every session, and only [HerdLens.All] has them all. */
    fun tallied(status: HerdStatus): HerdControls =
        if (lens.ofSessions && status == this.status) copy(status = null) else copy(status = status, lens = HerdLens.All)

    /** After a tap in the heading of a repository, which counts what the view shows. */
    fun counted(status: HerdStatus): HerdControls = copy(status = status.takeIf { it != this.status })

    /** Null shows every origin, and so does picking the same one again. */
    fun from(origin: SessionOrigin?): HerdControls = copy(origin = origin.takeIf { it != this.origin })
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
    /** What its repository is called. */
    val repo: String = "",
    /** How long it has rested; null while it works. */
    val rest: Words? = null,
    /** One line says it all: nothing stands between it and the work it does on its own. */
    val brief: Boolean = false,
)

/** A session that needs the operator. */
data class NeedRow(val row: HerdRow, val need: Need)

/** What the operator is needed for, above everything else. */
data class Needs(
    val rows: List<NeedRow> = emptyList(),
    /** How many of [rows] still need the operator. The others only say what became of an answer. */
    val count: Int = 0,
    /** How many more there are that a filter keeps out. */
    val outside: Int = 0,
    /** The servers and machines that couldn't be asked for everything that decides. */
    val unread: List<String> = emptyList(),
    /** Whether a session belongs here isn't known yet, or this app is too old to know. */
    val unsure: Boolean = false,
) {
    /** Only what was really read shows that nothing does. */
    val none: Boolean
        get() = count == 0 && outside == 0 && unread.isEmpty() && !unsure
}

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

    /** Those that neither need the operator nor have a pull request, the working ones first. */
    data class Working(override val rows: List<HerdRow>) : HerdSection {
        override val collapsed: Boolean
            get() = false

        val heading: Words
            get() = words(if (rows.any { it.card.status == SessionStatus.running }) R.string.android_herd_on_their_own else R.string.topbar_idle_label)
    }

    /** An epic with the sessions of its children. */
    data class Epic(
        val server: UUID,
        val group: EpicGroup,
        /** How long it has been running. */
        val clock: Words?,
        override val rows: List<HerdRow>,
        override val collapsed: Boolean,
        val unfolded: Boolean,
        /** How many of its sessions are shown further up, because they need the operator. */
        val above: Int = 0,
    ) : HerdSection {
        val epic: ServerEpic
            get() = ServerEpic(server, group.key, group.remote?.host?.instanceId)
    }

    data class Repo(
        val name: String,
        /** How many of its sessions are shown further up instead: with their epic, or because they need the operator. */
        val above: Int,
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
    /** It can't do anything before it is set up in the browser. */
    val setupPending: Boolean = false,
    /** Its outage needn't be said. An empty list always says why. */
    val dismissed: Boolean = false,
)

/** How many sessions there are and what they are at. A finished one counts only in the total. */
data class HerdTallies(val total: Int, val counts: Map<HerdStatus, Int>)

data class HerdUiState(
    val controls: HerdControls = HerdControls(),
    val repos: List<RepoChip> = emptyList(),
    /** Null in a view that isn't about all sessions, and until a server has said which it has. */
    val needs: Needs? = null,
    val content: HerdContent = HerdContent.Loading,
    val servers: List<ServerLine> = emptyList(),
    val refreshing: Boolean = false,
    /** Of every session in the repository picked, whatever else is. Null until a server has said which it has. */
    val tallies: HerdTallies? = null,
    /** How many sessions each origin would show. */
    val origins: Map<SessionOrigin, Int> = emptyMap(),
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
    val inLens =
        own.mapValues { (source, listed) ->
            val byId = listed.associateBy { it.session.id }
            HerdPartition.shown(
                    listed.map { it.session },
                    controls.lens,
                    source.feed.herd::shown,
                    { byId.getValue(it.id).stage },
                    { source.feed.herd.inReview(it.id) },
                )
                .map { byId.getValue(it.id) }
        }
    // What a machine passes on doesn't say whose turn it is.
    val mirroredInLens = if (controls.lens == HerdLens.All) mirrored else emptyList()
    val inView = inLens.mapValues { (_, listed) -> listed.filtered() }
    val mirroredInView = mirroredInLens.filtered()
    val picking = controls.status != null || controls.origin != null
    // Then also what has no session.
    val everything = controls.lens == HerdLens.All && !picking
    fun List<Listed>.picked() =
        filter { (controls.status == null || it.status == controls.status) && (controls.origin == null || SessionOrigin.of(it.session) == controls.origin) }
    val shownBySource = inView.mapValues { (_, listed) -> listed.picked() }
    val shownMirrored = mirroredInView.picked()
    val turns = if (controls.lens == HerdLens.All) present.associate { it.key to NeedsYou.of(it) } else emptyMap()
    val shownKeys = (shownBySource.values.flatten() + shownMirrored).mapTo(mutableSetOf()) { it.key }
    /** What each of them needs, also if it is only kept here. */
    val needed =
        present
            .mapNotNull { at ->
                val need = turns[at.key]?.need
                val held = controls.held[at.key]?.takeIf { turns.isNotEmpty() }
                when {
                    held != null -> at to (need?.takeIf { it.kind == held } ?: Need(held))
                    need != null && at.key in shownKeys -> at to need
                    else -> null
                }
            }
    val above = needed.mapTo(mutableSetOf()) { it.first.key }
    val showCli = SessionBadges.showsCli(shownBySource.values.flatten().map { it.session } + shownMirrored.map { it.session })
    val several = sources.size > 1
    val notes = IntegratedNotes(sources)
    fun row(at: Listed): HerdRow {
        val offered = ActionSituation.of(at.source.feed, at.session.id, now)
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
            repo = at.repo,
            rest = resting(at, now),
            brief = controls.lens == HerdLens.All && at.stage == HerdStage.Active,
        )
    }
    val places = EpicPlaces(sources)
    // The repository filter goes by the epic's: a machine's checkout of it may have another name.
    val inList = (inLens.values.flatten() + mirroredInLens).picked().mapTo(mutableSetOf()) { it.key }
    // Also those that aren't shown: with them the epic isn't one that nobody works on.
    val joined =
        present
            .mapNotNull(places::of)
            .filter { (place, _) -> repo == null || repo.name == (places.remote[place]?.repoName ?: HerdPartition.repoName(place.key.repo)) }
            .groupBy({ it.first }, { it.second })
            .mapValues { (_, all) -> all.filter { it.at.key in inList && it.at.stage != HerdStage.Shelved } }
    val away = joined.values.flatten().mapTo(mutableSetOf()) { it.at.key }
    members += away
    fun section(server: UUID, group: EpicGroup, all: List<HerdRow>): HerdSection.Epic {
        // A step of an epic shows where it stands, so it is never only a line.
        val rows = all.filter { it.key !in above }.map { it.copy(brief = false) }
        val epic = ServerEpic(server, group.key, group.remote?.host?.instanceId)
        val clock = group.digest?.let { EpicText.clock(it.epic, now) }
        return HerdSection.Epic(server, group, clock, rows, epic in controls.collapsedEpics, epic in controls.unfoldedEpics, all.size - rows.size)
    }
    fun rows(group: EpicGroup, joined: List<Joined>) = joined.map { row(it.at).copy(chain = group.digest?.chain(it.child.number)) }
    for ((source, all) in shownBySource) {
        shown += all
        val listed = all.filter { it.key !in away }
        val byId = listed.associateBy { it.session.id }
        val more = joined.filterKeys { it.server == source.server && it.host == null }.mapKeys { it.key.key }
        // With the path of each of its checkouts there.
        val paths =
            (own.getValue(source).filtered().map { it.session.repoPath } + more.keys.map { it.repo }).toSet().takeIf { repo != null }.orEmpty()
        val groups =
            if (repo != null && paths.isEmpty()) emptyList()
            else
                EpicGroups.of(listed.map { it.session }, source.feed.herd, source.epics, everything, paths, more) {
                    byId.getValue(it.id).stage
                }
        for (group in groups) {
            val others = more[group.key].orEmpty()
            val own = group.sessions.dropLast(others.size)
            members += own.map { SessionKey(source.server, it.id) }
            val rows =
                own.map { session ->
                    val child = group.digest?.child(session.id, session.issueNumber)
                    row(byId.getValue(session.id)).copy(chain = child?.let { group.digest.chain(it.number) })
                }
            epicSections += section(source.server, group, rows + rows(group, others))
        }
    }
    shown += shownMirrored
    val led = places.remote.filterValues { repo == null || it.repoName == repo.name }
    val ledGroups =
        EpicGroups.ofMachines(led, joined, everything) { place ->
            sources.first { it.server == place.server }.feed.machines[place.host]?.herd?.sessions.orEmpty()
        }
    for ((place, group) in ledGroups) epicSections += section(place.server, group, rows(group, joined[place].orEmpty()))
    val stages = shown.filter { it.key !in members && it.key !in above }.groupBy { it.stage }
    val working =
        stages[HerdStage.Active]
            ?.takeIf { controls.lens == HerdLens.All }
            ?.let(MergedHerd::inOrder)
            ?.sortedBy { it.status != HerdStatus.Running }
    val waiting =
        if (controls.lens != HerdLens.All || repo != null || picking) emptyMap()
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
                        controls.origin != null ->
                            SessionOrigin.emptyText(controls.origin, repo != null || controls.status != null || controls.lens == HerdLens.Ready)
                        controls.status != null && repo != null ->
                            words(R.string.herd_status_repo_filter_empty, words(controls.status.label), repo.name)
                        controls.status != null -> words(R.string.herd_status_filter_empty, words(controls.status.label))
                        repo != null -> words(R.string.herd_repo_filter_empty, repo.name)
                        controls.lens == HerdLens.Ready -> words(R.string.herd_ready_empty)
                        else -> words(R.string.native_sidebar_empty)
                    }
                )
            controls.layout.byRepo -> HerdContent.Sections(epicSections + repoSections(shown, members + above, controls, ::row))
            else ->
                HerdContent.Sections(
                    listOfNotNull(working?.let { HerdSection.Working(it.map(::row)) }) +
                        epicSections +
                        HerdStage.entries.mapNotNull { stage ->
                            if (working != null && stage == HerdStage.Active) return@mapNotNull null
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
        needs =
            if (controls.lens != HerdLens.All || sources.none { it.feed.loaded }) null
            else
                Needs(
                    rows =
                        needed.groupBy({ it.second.kind }, { it.first }).toSortedMap().values.flatMap(MergedHerd::inOrder).map { at ->
                            NeedRow(row(at).copy(brief = false), needed.first { it.first === at }.second)
                        },
                    count = needed.count { (at, _) -> turns[at.key]?.need != null },
                    outside = turns.count { (key, turn) -> turn.need != null && key !in above },
                    unread =
                        sources.filterNot(NeedsYou::known).map { it.name } +
                            sources.flatMap { it.feed.machines.values }.filter { !NeedsYou.known(it) && !merged.hides(it) }.map { it.host.name },
                    unsure = turns.values.any { it.unsure },
                ),
        content = content,
        servers =
            sources.map {
                ServerLine(
                    it.server,
                    it.name,
                    freshness(it.feed),
                    it.feed.loaded && it.feed.incomplete,
                    it.feed.live && it.feed.herd.setupPending,
                    shown.isNotEmpty() && it.server in controls.dismissed,
                )
            },
        refreshing = sources.any { it.feed.refreshing },
        tallies =
            if (sources.none { it.feed.loaded }) null
            else present.filtered().let { all -> HerdTallies(all.size, all.mapNotNull { it.status }.groupingBy { it }.eachCount()) },
        origins = SessionOrigin.counts((inView.values.flatten() + mirroredInView).map { it.session }),
        // A server ends only its own.
        merged = stages[HerdStage.Merged].orEmpty().filter { it.machine == null }.map { it.key },
        waiting = waiting,
        settles =
            if (controls.lens != HerdLens.All || picking) emptyList()
            else notes.unlisted().filter { repo == null || HerdPartition.repoName(it.repo) == repo.name },
        searchable = present.map { searchable(it, now) },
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

private fun resting(at: Listed, now: Long): Words? {
    val shown = at.herd.shown(at.session)
    if (shown == SessionStatus.running) return null
    val since = at.herd.activity[at.session.id]?.lastActivityTs?.takeIf { it > 0 } ?: at.session.updatedAt
    return listOf(words(SessionCard.statusText(shown)), Words.Plain(DoneRules.ago(now - since))).joined(" ")
}

/** It needs the operator when blocked, or stopped on the way with nothing going on (`IOSCommandBarContext.swift`), unless shelved. */
private fun searchable(at: Listed, now: Long): CommandSession {
    val shown = at.herd.shown(at.session)
    val offered = ActionSituation.of(at.source.feed, at.session.id, now)?.let(ActionRules::offered).orEmpty()
    return CommandSession(
        at.key,
        at.session.name,
        at.session.desig,
        at.repo,
        at.session.prompt,
        SessionCard.statusOf(at.session, at.herd),
        needsYou =
            at.stage != HerdStage.Shelved &&
                (shown == SessionStatus.blocked || (at.session.autopilotPaused && shown != SessionStatus.running)),
        at.session.updatedAt,
        shelved = if (SessionAction.Shelve in offered) at.session.shelved == true else null,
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
            val rows =
                all.filter { it.key !in epicMembers }.groupBy { it.stage }.toSortedMap().values.flatMap(MergedHerd::inOrder)
            HerdSection.Repo(
                name,
                all.size - rows.size,
                all.mapNotNull { it.status }.groupingBy { it }.eachCount(),
                rows.map { row(it).copy(stageTag = RepoRow(it.session, it.stage, it.status).stageTag) },
                name in controls.layout.collapsedRepos,
            )
        }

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

    /** The start of issues from Next, which outlives a turn of the phone. */
    val start = BatchStart()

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
        combine(connection.feed.state, connection.epics.directory.entries, connection.identity.state, name(connection), connection.defaults.state) { feed, epics, identity, name, defaults ->
            val id = connection.profile.id
            // The next outage is news again.
            if (feed.live && id in controls.value.dismissed) controls.update { it.copy(dismissed = it.dismissed - id) }
            HerdSource(id, name, identity?.instance, feed, epics, defaults)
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

    /** A tap on a number in the header. */
    fun tally(status: HerdStatus) = controls.update { it.tallied(status) }

    /** A tap on a number in the heading of a repository. */
    fun count(status: HerdStatus) = controls.update { it.counted(status) }

    fun clearStatus() = controls.update { it.copy(status = null) }

    fun clearFilters() = controls.update { it.copy(repo = null, status = null, origin = null) }

    /** Keeps [session] where it is among those that need the operator, until [release]. */
    fun hold(session: SessionKey, kind: Need.Kind) = controls.update { it.copy(held = it.held + (session to kind)) }

    fun release(session: SessionKey) = controls.update { it.copy(held = it.held - session) }

    fun pickOrigin(origin: SessionOrigin?) = controls.update { it.from(origin) }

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

    /** Where New Task opens: where a draft or a start waits, before [taskServer]. */
    fun newTaskServer(connections: List<ServerConnection>, waits: (ServerConnection) -> Boolean = { it.newTask.holds }): UUID? {
        val last = taskServer(connections)
        val waiting = connections.filter(waits).map { it.profile.id }
        return waiting.firstOrNull { it == last } ?: waiting.firstOrNull() ?: last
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
