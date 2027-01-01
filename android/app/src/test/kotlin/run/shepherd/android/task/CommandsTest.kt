package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex
import run.shepherd.android.api.models.SlashCommand
import run.shepherd.android.api.models.SlashCommandScope

fun command(
    name: String,
    vararg providers: AgentProvider = arrayOf(claude, codex),
    description: String = "Command",
    invocations: Map<String, String>? = null,
) = SlashCommand(name, description, SlashCommandScope.project, providers = providers.toList(), invocations = invocations)

/** The trigger and command cases of `IssuePickerTests.swift`. */
class CommandsTest {
    /** `|` is the cursor. What stands before it opened the list if it was [typed]. */
    private fun insert(command: SlashCommand, text: String, current: AgentProvider = claude, typed: Boolean = true): Commands.Insertion? {
        val prompt = text.replace("|", "")
        val cursor = text.indexOf('|')
        return Commands.insert(command, prompt, cursor, if (typed) Commands.trigger(prompt, cursor) else null, current)
    }

    private fun Commands.Insertion.shown() = prompt.replaceRange(cursor, cursor, "|")

    @Test
    fun `what stands before the cursor is the trigger`() {
        val text = "🐑 fix #41 tail"
        assertEquals(Commands.Trigger('#', "41", text.indexOf('#')), Commands.trigger(text, text.indexOf(" tail")))
        assertEquals(Commands.Trigger('/', "", 0), Commands.trigger("/", 1))
        assertEquals(Commands.Trigger('$', "rev", 5), Commands.trigger("fix\n\n\$rev", 9))
        for (other in listOf("C#", "##", "#41 tail", "a#41", "and/or", "/ship\n", "")) assertNull(Commands.trigger(other, other.length), other)
    }

    @Test
    fun `a list opens when its symbol is typed, and not again`() {
        assertEquals('/', Commands.typed("", "/", 1)?.symbol)
        assertEquals('#', Commands.typed("fix  tail", "fix # tail", 5)?.symbol)
        // Taken back to the symbol, pasted together with other text, or only the cursor moved.
        assertNull(Commands.typed("/s", "/", 1))
        assertNull(Commands.typed("", "fix /", 5))
        assertNull(Commands.typed("/", "/", 1))
        assertNull(Commands.typed("and", "and/", 4))
    }

    @Test
    fun `the symbol says whose commands`() {
        assertEquals(claude, Commands.provider(Commands.Trigger('/', "", 0), codex))
        assertEquals(codex, Commands.provider(Commands.Trigger('$', "", 0), claude))
        assertEquals(codex, Commands.provider(Commands.Trigger('#', "", 0), codex))
        assertEquals(codex, Commands.provider(null, codex))
    }

    @Test
    fun `names that start with the search come first, then names and descriptions with it`() {
        fun names(search: String, vararg commands: SlashCommand) = Commands.matches(commands.toList(), search).map { it.name }
        val all = arrayOf(command("pre-ship"), command("release", description = "Ship the changes"), command("SHIP-it"), command("ship"), command("other"))
        assertEquals(listOf("SHIP-it", "ship", "pre-ship", "release"), names("  ship \n", *all))
        assertEquals(all.map { it.name }, names(" \n ", *all))
    }

    @Test
    fun `Claude's command goes to the front, Codex's stays where it is`() {
        assertEquals("/ship |fix the bug  tail", insert(command("ship"), "fix the bug /sh| tail", codex)?.shown())
        assertEquals("fix \$ship |tail", insert(command("ship"), "fix \$sh| tail")?.shown())
        assertEquals(codex, insert(command("ship"), "\$sh|")?.provider)
    }

    @Test
    fun `without a trigger the prompt stays`() {
        assertEquals("/ship |fix the bug", insert(command("ship"), "fix| the bug")?.shown())
        assertEquals("fix \$ship |the bug", insert(command("ship"), "fix| the bug", codex)?.shown())
        assertEquals("/ship |fix #41", insert(command("ship"), "fix #41|", typed = false)?.shown())
        // Opened with the button, so these are the operator's words.
        assertEquals("/ship |Look at /etc/hosts", insert(command("ship"), "Look at /etc/hosts|", typed = false)?.shown())
        assertEquals("/ship |The budget is \$5", insert(command("ship"), "The budget is \$5|", typed = false)?.shown())
        assertEquals("Look at /etc/hosts \$ship |", insert(command("ship"), "Look at /etc/hosts|", codex, typed = false)?.shown())
        assertEquals("/ship |", insert(command("ship"), "|")?.shown())
    }

    @Test
    fun `a command only one CLI knows pins it`() {
        assertEquals(CommandPin("/ship", claude), insert(command("ship", claude), "|", codex)?.pin)
        assertEquals(CommandPin("/ship", claude), insert(command("ship").copy(providers = null), "|", codex)?.pin)
        assertNull(assertNotNull(insert(command("ship"), "|")).pin)
    }

    @Test
    fun `what the server doesn't say how to write can't be picked`() {
        assertNull(insert(command("plugin", codex, invocations = emptyMap()), "keep \$plug| text"))
        assertNull(insert(command("plugin", claude, codex, invocations = mapOf("codex" to "\$p", "claude" to "")), "|"))
        assertNull(insert(command("new", AgentProvider.unknown_default_open_api), "|"))
        assertEquals("\$p:run |", insert(command("run", codex, invocations = mapOf("codex" to "\$p:run")), "|")?.shown())
        assertEquals("/p:run |", insert(command("run").copy(invocationName = "p:run"), "|")?.shown())
    }
}
