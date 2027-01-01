package run.shepherd.android.task

import kotlinx.serialization.Serializable
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.SlashCommand

/** A command in the prompt that only [provider] knows. It counts while [token] is in the prompt. */
@Serializable data class CommandPin(val token: String, val provider: AgentProvider)

/** The slash commands and `$` skills of the two CLIs, and how they get into the prompt (`ComposeModel.swift`). */
object Commands {
    /** What is being written just before the cursor: [symbol] at [start], and [query] after it. */
    data class Trigger(val symbol: Char, val query: String, val start: Int)

    /** The prompt with a command in it, the cursor after that, and the CLI it is for. */
    data class Insertion(val prompt: String, val cursor: Int, val provider: AgentProvider, val pin: CommandPin?)

    private val triggers = listOf(Regex("""(?:^|\s)(#)([^\s#]*)\z"""), Regex("""(?:^|\s)([/$])(\S*)\z"""))

    fun trigger(text: String, cursor: Int): Trigger? {
        val before = text.take(cursor)
        val match = triggers.firstNotNullOfOrNull { it.find(before) } ?: return null
        val (symbol, query) = match.destructured
        return Trigger(symbol.single(), query, match.groups[1]!!.range.first)
    }

    /** The symbol that was typed just now, as the only change to [before]. Nothing else opens a list by itself. */
    fun typed(before: String, text: String, cursor: Int): Trigger? =
        trigger(text, cursor)?.takeIf { it.query.isEmpty() && text.removeRange(it.start, cursor) == before }

    /** Whose commands to offer. */
    fun provider(trigger: Trigger?, current: AgentProvider): AgentProvider =
        when (trigger?.symbol) {
            '/' -> AgentProvider.claude
            '$' -> AgentProvider.codex
            else -> current
        }

    /** Those that start with [search] first. */
    fun matches(commands: List<SlashCommand>, search: String): List<SlashCommand> {
        val wanted = search.trim()
        val (first, others) = commands.partition { it.name.startsWith(wanted, ignoreCase = true) }
        return first + others.filter { it.name.contains(wanted, ignoreCase = true) || it.description.contains(wanted, ignoreCase = true) }
    }

    /**
     * Puts [command] into [prompt]: for Claude at the front, where it has to be, for Codex at the cursor. It
     * replaces the trigger there, and nothing else. Null when the command can't be written out.
     */
    fun insert(command: SlashCommand, prompt: String, cursor: Int, current: AgentProvider): Insertion? {
        val trigger = trigger(prompt, cursor)?.takeIf { it.symbol != '#' }
        val known = (command.providers?.ifEmpty { null } ?: listOf(AgentProvider.claude)) - AgentProvider.unknown_default_open_api
        val wanted = provider(trigger, current)
        val provider = if (wanted in known) wanted else known.firstOrNull() ?: return null
        val written = (if (provider == AgentProvider.codex) "$" else "/") + (command.invocationName ?: command.name)
        // Where the server says how to write it, nothing is made up.
        val token = command.invocations.let { if (it == null) written else it[provider.value] }?.ifEmpty { null } ?: return null
        val head = prompt.take(trigger?.start ?: cursor)
        val tail = prompt.drop(cursor)
        val pin = CommandPin(token, provider).takeIf { known.size == 1 }
        if (provider == AgentProvider.claude) return Insertion("$token ${(head + tail).trim()}", token.length + 1, provider, pin)
        val gap = if (head.isEmpty() || head.last().isWhitespace()) "" else " "
        val start = "$head$gap$token "
        return Insertion(start + tail.trimStart(), start.length, provider, pin)
    }
}
