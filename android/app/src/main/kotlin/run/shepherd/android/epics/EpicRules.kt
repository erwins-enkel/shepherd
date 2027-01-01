package run.shepherd.android.epics

import java.net.URI
import java.net.URISyntaxException
import run.shepherd.android.R
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicMode
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState

/** An open pull request of a child whose session ended. */
data class ArchivedReview(val issue: Long, val title: String, val number: Long, /** Null when the link can't be used. */ val url: String?)

/** One choice of where an epic's children run; [id] null lets the server decide. */
data class MachineOption(val id: String?, val label: Words)

/** Which actions an epic and its children offer and where they lead (`IOSEpicPolicy.swift`). */
object EpicRules {
    enum class Action {
        Pause, Resume, Approve
    }

    fun actions(epic: Epic): List<Action> =
        when (epic.run.status) {
            EpicRunStatus.running ->
                listOfNotNull(
                    Action.Pause,
                    Action.Approve.takeIf { epic.run.mode == EpicMode.attended && epic.children.any { it.isReady } },
                )
            EpicRunStatus.paused -> listOf(Action.Resume)
            else -> emptyList()
        }

    fun canStart(child: EpicChild): Boolean =
        child.sessionId == null &&
            child.elsewhere == null &&
            (child.state == EpicChildState.ready || child.state == EpicChildState.blocked)

    fun issue(child: EpicChild) = IssueRef(number = child.number, url = child.url, title = child.title, body = child.body)

    /**
     * The listed session of a child: the one the epic names, in whatever repository it runs, or else a live one of
     * the epic's [repo] that works on its issue. Never one for a child on another machine. A session's own
     * `epicParent` doesn't matter: the server leaves it out for some children, such as those started by hand.
     */
    fun session(child: EpicChild, repo: String, sessions: List<Session>): Session? =
        if (child.elsewhere != null) null
        else
            sessions.firstOrNull { it.id == child.sessionId }
                ?: sessions.firstOrNull { it.repoPath == repo && it.issueNumber == child.number && it.status != SessionStatus.archived }

    /**
     * The same, wherever the child was sent. [host] is the machine that leads the epic, null for the server of [feed]
     * itself, whose own id is [instance]. Only one that opens under its id: of two with the same, just one does.
     */
    fun session(child: EpicChild, repo: String, feed: FeedState, instance: String?, host: String?): Session? {
        val there = child.elsewhere
        val at = there?.host?.instanceId ?: host
        val sessions = if (at == null || at == instance) feed.herd.sessions else feed.machines[at]?.herd?.sessions.orEmpty()
        val session = if (there == null) session(child, repo, sessions) else sessions.firstOrNull { it.id == there.sessionId }
        return session?.takeIf { feed.session(it.id)?.host?.instanceId == it.host?.instanceId }
    }

    /** What that session is called, only if the epic itself names it for a child in flight. */
    fun task(child: EpicChild, session: Session): String? =
        session.desig.takeIf { child.isInFlight && session.id == (child.sessionId ?: child.elsewhere?.sessionId) }

    fun parentUrl(epic: Epic): String? =
        safeUrl(epic.parentUrl) ?: epic.children.firstNotNullOfOrNull { forgeUrl(it.url, "issues", epic.parentIssueNumber) }

    fun prUrl(child: EpicChild): String? = prNumber(child)?.let { forgeUrl(child.url, "pull", it) }

    fun prNumber(child: EpicChild): Long? = child.prNumber ?: child.elsewhere?.prNumber

    /** Null for anything but a link to a web page. */
    fun safeUrl(url: String?): String? = url?.takeIf { parsed(it) != null }

    private fun parsed(url: String): URI? =
        try {
            URI(url).takeIf { it.scheme?.lowercase() in setOf("http", "https") && !it.host.isNullOrEmpty() }
        } catch (_: URISyntaxException) {
            null
        }

    /** The address next to that of an issue: another issue, or a pull request. */
    fun forgeUrl(issue: String, kind: String, number: Long): String? {
        val url = parsed(issue) ?: return null
        val parts = url.path.split('/').filter { it.isNotEmpty() }
        if (number <= 0 || parts.size < 4 || parts[parts.size - 2] != "issues" || parts.last().toLongOrNull() == null) return null
        return URI(url.scheme, url.authority, (listOf("") + parts.dropLast(2) + kind + number.toString()).joinToString("/"), null, null)
            .toString()
    }

    /** Pull requests the server confirmed as open. A child with a listed session has its own row. */
    fun archivedReviews(epic: Epic, sessions: List<Session>): List<ArchivedReview> {
        val listed =
            sessions
                .filter { it.status != SessionStatus.archived && it.repoPath == epic.repoPath }
                .mapNotNullTo(mutableSetOf()) { it.issueNumber }
        return epic.children.mapNotNull { child ->
            val review = child.archivedReview?.takeIf { !child.isMerged && child.number !in listed }
            review?.let { ArchivedReview(child.number, child.title, it.number, safeUrl(it.url)) }
        }
    }

    /**
     * Where the children can run. Nothing to choose as long as there is only this server. [available] has it
     * first; [stored] is offered even while it isn't connected, under its name from [known].
     */
    fun machines(available: List<SessionHost>, stored: String?, known: List<SessionHost>): List<MachineOption> {
        if (available.size <= 1 && stored == null) return emptyList()
        val connected =
            available.mapIndexed { index, host ->
                MachineOption(
                    host.instanceId,
                    if (index == 0) words(R.string.epic_machine_here, host.name)
                    else platform(host)?.let { words(R.string.newtask_runon_machine, host.name, it) } ?: Words.Plain(host.name),
                )
            }
        val missing =
            stored
                ?.takeIf { id -> available.none { it.instanceId == id } }
                ?.let { id ->
                    val name = known.firstOrNull { it.instanceId == id }?.name ?: id.take(8)
                    MachineOption(id, words(R.string.epic_machine_offline, name))
                }
        return listOf(MachineOption(null, words(R.string.newtask_runon_auto))) + connected + listOfNotNull(missing)
    }

    private fun platform(host: SessionHost): String? =
        when (host.platform) {
            InstancePlatform.linux -> "Linux"
            InstancePlatform.macos -> "macOS"
            InstancePlatform.windows -> "Windows"
            InstancePlatform.unknown_default_open_api -> null
        }
}
