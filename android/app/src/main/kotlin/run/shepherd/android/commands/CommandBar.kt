package run.shepherd.android.commands

import java.util.Locale
import run.shepherd.android.R
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** A session as far as the command bar needs to know it. */
data class CommandSession(
    val key: SessionKey,
    val name: String,
    val desig: String,
    val repo: String,
    val prompt: String,
    val status: Words,
    /** It can't go on without the operator. */
    val needsYou: Boolean,
    val updatedAt: Long,
)

sealed interface CommandAction {
    data class Open(val session: SessionKey) : CommandAction

    data class PickRepo(val name: String) : CommandAction

    data class PickLens(val lens: HerdLens) : CommandAction

    data object NewTask : CommandAction

    data class NextNeedsYou(val session: SessionKey) : CommandAction

    data object ManageServers : CommandAction
}

data class CommandRow(
    val action: CommandAction,
    val title: String,
    val desig: String = "",
    val repo: String = "",
    val status: String = "",
    /** What to highlight: indices into [Fuzzy.characters]. */
    val titleHits: List<Int> = emptyList(),
    val desigHits: List<Int> = emptyList(),
    val repoHits: List<Int> = emptyList(),
    val rank: Int = 0,
) {
    /** What a pin remembers. It is stored. */
    val key: String
        get() =
            when (action) {
                is CommandAction.Open -> "s:${action.session.server}/${action.session.session}"
                is CommandAction.PickRepo -> "r:${action.name}"
                is CommandAction.PickLens -> "l:${action.lens.name}"
                CommandAction.NewTask -> "c:newTask"
                is CommandAction.NextNeedsYou -> "c:nextNeedsYou"
                CommandAction.ManageServers -> "c:servers"
            }
}

data class CommandGroup(val kind: Kind, val title: String, val rows: List<CommandRow>) {
    /** The order between groups that fit equally well. */
    enum class Kind { Sessions, Repos, Lenses, Commands, Pinned, NeedsYou }
}

/** What can be done right now. */
data class CommandAvailability(
    val newTask: Boolean = false,
    val servers: Boolean = true,
    /** The open session, which is no answer to "what is next". */
    val selected: SessionKey? = null,
)

/**
 * What the command bar lists for a query (`IOSCommandBarPresentation.swift`). [text] turns words into the
 * operator's language, which is what is searched.
 */
class CommandBar(private val text: (Words) -> String) {
    fun groups(
        query: String,
        sessions: List<CommandSession>,
        repos: List<RepoChip>,
        availability: CommandAvailability = CommandAvailability(),
        pins: List<String> = emptyList(),
    ): List<CommandGroup> {
        val wanted = query.trim().lowercase(Locale.ROOT)
        val ordered = inOrder(sessions)
        val groups =
            listOf(
                group(CommandGroup.Kind.Sessions, R.string.commandbar_group_sessions, ordered.mapNotNull { row(it, wanted) }),
                group(CommandGroup.Kind.Repos, R.string.commandbar_group_repos, repos.mapNotNull { simple(CommandAction.PickRepo(it.name), it.name, wanted) }),
                group(
                    CommandGroup.Kind.Lenses,
                    R.string.commandbar_group_lenses,
                    HerdLens.entries.mapNotNull { simple(CommandAction.PickLens(it), text(words(it.label)), wanted) },
                ),
                group(CommandGroup.Kind.Commands, R.string.commandbar_group_commands, commands(ordered, availability, wanted)),
            )
        val all = groups.flatMap { it.rows }.associateBy { it.key }
        val pinned = group(CommandGroup.Kind.Pinned, R.string.commandbar_group_pinned, pins.distinct().mapNotNull(all::get))
        val rest = groups.map { group -> group.copy(rows = group.rows.filter { it.key !in pins }) }
        return (listOf(pinned) + if (wanted.isEmpty()) unasked(rest, sessions) else rest.filter { it.rows.isNotEmpty() }.sortedWith(bestFirst))
            .filter { it.rows.isNotEmpty() }
    }

    /** Without a query, what waits for the operator leads and the commands are left out. */
    private fun unasked(groups: List<CommandGroup>, sessions: List<CommandSession>): List<CommandGroup> {
        val waiting = sessions.filter { it.needsYou }.map { CommandAction.Open(it.key) }.toSet()
        val (first, others) = groups.first().rows.partition { it.action in waiting }
        val needsYou = CommandGroup(CommandGroup.Kind.NeedsYou, text(words(R.string.common_needs_you, first.size)), first)
        return listOf(needsYou, groups.first().copy(rows = others)) + groups.drop(1).filter { it.kind != CommandGroup.Kind.Commands }
    }

    private fun group(kind: CommandGroup.Kind, title: Int, rows: List<CommandRow>) =
        CommandGroup(kind, text(words(title)), if (kind == CommandGroup.Kind.Pinned) rows else rows.sortedByDescending { it.rank })

    private fun row(session: CommandSession, wanted: String): CommandRow? {
        val title = session.name.ifEmpty { session.desig }
        val inTitle = Fuzzy.score(wanted, title)
        val inDesig = Fuzzy.score(wanted, session.desig)?.let { it.copy(score = it.score - ASIDE) }
        val inRepo = Fuzzy.score(wanted, session.repo)?.let { it.copy(score = it.score - ASIDE) }
        val best = listOfNotNull(inTitle, inDesig, inRepo).maxByOrNull { it.score }
        if (best == null && !session.prompt.lowercase(Locale.ROOT).contains(wanted)) return null
        fun hits(match: Fuzzy.Match?) = if (match != null && match === best) match.positions else emptyList()
        return CommandRow(
            CommandAction.Open(session.key),
            title,
            session.desig.takeIf { it != title }.orEmpty(),
            session.repo,
            text(session.status),
            hits(inTitle),
            hits(inDesig),
            hits(inRepo),
            best?.score ?: MENTIONED,
        )
    }

    private fun simple(action: CommandAction, title: String, wanted: String, keywords: String = ""): CommandRow? {
        val match = Fuzzy.score(wanted, title)
        if (match == null && !keywords.lowercase(Locale.ROOT).contains(wanted)) return null
        return CommandRow(action, title, titleHits = match?.positions.orEmpty(), rank = match?.score ?: MENTIONED)
    }

    private fun commands(sessions: List<CommandSession>, availability: CommandAvailability, wanted: String): List<CommandRow> {
        fun of(action: CommandAction, title: Int, keywords: Int? = null) =
            simple(action, text(words(title)), wanted, keywords?.let { text(words(it)) }.orEmpty())
        val next = sessions.firstOrNull { it.needsYou && it.key != availability.selected }
        return listOfNotNull(
            if (availability.newTask) of(CommandAction.NewTask, R.string.commandbar_cmd_new_task, R.string.commandbar_cmd_new_task_kw) else null,
            next?.let {
                of(CommandAction.NextNeedsYou(it.key), R.string.commandbar_cmd_next_needs_you, R.string.commandbar_cmd_next_needs_you_kw)
            },
            if (availability.servers) of(CommandAction.ManageServers, R.string.native_toolbar_servers) else null,
        )
    }

    companion object {
        /** A hit in the task number or the repository counts less than one in the title. */
        private const val ASIDE = 100
        /** Only the prompt or a keyword has it. */
        private const val MENTIONED = 500

        private val bestFirst = compareByDescending<CommandGroup> { it.rows.first().rank }.thenBy { it.kind }

        /** Those that need the operator first, then the latest. */
        fun inOrder(sessions: List<CommandSession>): List<CommandSession> =
            sessions.sortedWith(compareByDescending<CommandSession> { it.needsYou }.thenByDescending { it.updatedAt })
    }
}
