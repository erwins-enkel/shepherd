package run.shepherd.android.commands

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.commands.CommandGroup.Kind
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.RepoChip
import run.shepherd.android.herd.SessionKey
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words

/** The ranking cases of `IOSCommandBarTests.swift`, and those of `CommandRegistryTests.swift` that apply to a fixed set of commands. */
class CommandBarTest {
    private val server = UUID(0, 1)
    private val other = UUID(0, 2)
    private val english =
        mapOf(
            R.string.commandbar_cmd_new_task to "New task",
            R.string.commandbar_cmd_new_task_kw to "create start compose prompt",
            R.string.commandbar_cmd_next_needs_you to "Jump to next needs-you",
            R.string.commandbar_cmd_next_needs_you_kw to "waiting blocked attention",
            R.string.commandbar_cmd_shelve to "Shelve ",
            R.string.commandbar_cmd_unshelve to "Unshelve ",
            R.string.commandbar_cmd_shelve_kw to "shelve unshelve park hide",
            R.string.native_toolbar_servers to "Servers",
            R.string.herd_seg_next to "Next",
            R.string.topbar_herd_label to "Herd",
            R.string.herd_seg_ready to "Ready",
            R.string.herd_seg_done to "Done",
            R.string.herd_seg_owed to "Owed",
            R.string.status_working to "Working",
        )
    private val bar = CommandBar { words -> (words as Words.Key).let { (english[it.id] ?: "#") + it.arguments.joinToString("") { at -> (at as Words.Plain).text } } }
    private val chips = listOf(RepoChip("shepherd", setOf("/repos/shepherd", "/other/shepherd"), 1))

    private fun row(id: String, name: String, updated: Long = 1, repo: String = "shepherd", needsYou: Boolean = false, at: UUID = server, prompt: String = "do it") =
        CommandSession(SessionKey(at, id), name, "TASK-$id", repo, prompt, words(R.string.status_working), needsYou, updated)

    private fun groups(
        query: String,
        sessions: List<CommandSession> = emptyList(),
        availability: CommandAvailability = CommandAvailability(),
        pins: List<String> = emptyList(),
    ) = bar.groups(query, sessions, chips, availability, pins)

    private fun rows(query: String, sessions: List<CommandSession> = emptyList(), availability: CommandAvailability = CommandAvailability()) =
        groups(query, sessions, availability).flatMap { it.rows }

    @Test
    fun `without a query pins lead, then what needs the operator, then the latest`() {
        val sessions =
            listOf(row("old", "Old"), row("new", "New", 300), row("blocked", "Needs input", 2, needsYou = true), row("pinned", "Pinned input", needsYou = true))
        val pin = "s:$server/pinned"
        val groups = groups("  ", sessions, CommandAvailability(newTask = true), listOf("l:All", pin))
        assertEquals(listOf(Kind.Pinned, Kind.NeedsYou, Kind.Sessions, Kind.Repos, Kind.Lenses), groups.map { it.kind })
        assertEquals(listOf("l:All", pin), groups[0].rows.map { it.key })
        assertEquals("#1", groups[1].title)
        assertEquals(listOf("Needs input"), groups[1].rows.map { it.title })
        assertEquals(listOf("New", "Old"), groups[2].rows.map { it.title })
        val keys = groups.flatMap { it.rows }.map { it.key }
        assertEquals(keys.distinct(), keys)
    }

    @Test
    fun `without a query there are no commands, and nobody waiting is no group`() {
        val groups = groups("", listOf(row("1", "One")), CommandAvailability(newTask = true))
        assertEquals(listOf(Kind.Sessions, Kind.Repos, Kind.Lenses), groups.map { it.kind })
        assertEquals("shepherd" to "Working", groups[0].rows[0].let { it.repo to it.status })
        assertEquals(CommandAction.PickRepo("shepherd"), groups[1].rows[0].action)
        assertEquals(HerdLens.entries.map { english[it.label] }, groups[2].rows.map { it.title })
    }

    @Test
    fun `a query shows only the pins that match`() {
        val sessions = listOf(row("1", "Shepherd fix"), row("2", "Other", repo = "other"))
        val pins = listOf("c:servers", "r:shepherd", "s:$server/1", "s:$server/2", "s:$server/missing")
        val groups = groups("shepherd", sessions, pins = pins)
        assertEquals(listOf(Kind.Pinned), groups.map { it.kind })
        assertEquals(listOf("r:shepherd", "s:$server/1"), groups[0].rows.map { it.key })
    }

    @Test
    fun `with a query the group with the best match leads`() {
        val typed = groups("shepherd", listOf(row("1", "Shepherd fix")))
        assertEquals(listOf(Kind.Repos, Kind.Sessions), typed.map { it.kind })
        assertEquals((0..7).toList(), typed[0].rows[0].titleHits)
        // The repository fits better than the title does.
        assertEquals(emptyList<Int>() to (0..7).toList(), typed[1].rows[0].let { it.titleHits to it.repoHits })
        val sessions = listOf(row("exact", "Shepherd"), row("prefix", "Shepherd fix"))
        val pinned = groups("shepherd", sessions, pins = listOf("s:$server/exact"))
        assertEquals(listOf(Kind.Pinned, Kind.Repos, Kind.Sessions), pinned.map { it.kind })
        assertEquals(listOf("Shepherd fix"), pinned.last().rows.map { it.title })
    }

    @Test
    fun `a pinned command shows only while it can be used`() {
        val pins = listOf("c:servers", "c:newTask", "c:nextNeedsYou")
        assertEquals(listOf("c:servers", "c:newTask"), groups("", availability = CommandAvailability(newTask = true), pins = pins)[0].rows.map { it.key })
        assertTrue(groups("", availability = CommandAvailability(servers = false), pins = pins).none { it.kind == Kind.Pinned || it.kind == Kind.Commands })
        val waiting = listOf(row("1", "Waiting", needsYou = true), row("2", "Also waiting", needsYou = true))
        for (open in waiting)
            assertEquals("c:nextNeedsYou", groups("", waiting, CommandAvailability(selected = open.key), listOf("c:nextNeedsYou"))[0].rows[0].key)
    }

    @Test
    fun `a session is found by title, task number and repository, by its prompt only word for word`() {
        val sessions = listOf(row("7", "Repair", repo = "engine", prompt = "Explain the regression in the data loader"))
        val byNumber = rows("TASK-7", sessions).first()
        assertEquals((0..5).toList() to emptyList<Int>(), byNumber.desigHits to byNumber.titleHits)
        assertEquals(Fuzzy.score("TASK-7", "TASK-7")!!.score - 100, byNumber.rank)
        assertEquals((0..5).toList() to emptyList<Int>(), rows("engine", sessions).first().let { it.repoHits to it.titleHits })
        assertEquals((0..5).toList(), rows("repair", sessions).first().titleHits)
        val byPrompt = rows("data loader", sessions).first()
        assertEquals(500 to emptyList<Int>(), byPrompt.rank to byPrompt.titleHits)
        assertTrue(rows("regression loader", sessions).isEmpty())
        assertTrue(rows("repairTASK", sessions).isEmpty(), "one field at a time")
    }

    @Test
    fun `a session without a name goes by its task number`() {
        val row = rows("", listOf(row("7", ""))).first()
        assertEquals("TASK-7" to "", row.title to row.desig)
    }

    @Test
    fun `two servers may have the same session`() {
        val sessions = listOf(row("same", "One"), row("same", "One", at = other))
        assertEquals(listOf("s:$server/same", "s:$other/same"), rows("", sessions).take(2).map { it.key })
    }

    @Test
    fun `next needs-you leaves the open session out`() {
        val first = row("1", "First", needsYou = true)
        val second = row("2", "Second", needsYou = true)
        fun next(vararg sessions: CommandSession) =
            rows("Jump to next needs-you", sessions.toList(), CommandAvailability(selected = first.key)).map { it.action }.filterIsInstance<CommandAction.NextNeedsYou>()
        assertEquals(listOf(CommandAction.NextNeedsYou(second.key)), next(first, second))
        assertTrue(next(first, second.copy(needsYou = false)).isEmpty())
    }

    @Test
    fun `commands are found by keyword too, and only while they are available`() {
        assertTrue(rows("create", availability = CommandAvailability(newTask = true)).any { it.action == CommandAction.NewTask })
        assertFalse(rows("create").any { it.action == CommandAction.NewTask })
        assertTrue(rows("Servers").any { it.action == CommandAction.ManageServers })
        assertFalse(rows("Servers", availability = CommandAvailability(servers = false)).any { it.action == CommandAction.ManageServers })
    }

    @Test
    fun `the open session can be shelved, and unshelved once it is`() {
        val open = row("7", "Repair").copy(shelved = false)
        val sessions = listOf(open, row("8", "Other").copy(shelved = true))
        fun found(query: String, sessions: List<CommandSession>) =
            rows(query, sessions, CommandAvailability(selected = open.key)).filter { it.action is CommandAction.Shelve }.map { Triple(it.title, it.key, it.action) }
        val shelve = Triple("Shelve TASK-7", "c:shelve", CommandAction.Shelve(open.key, shelved = false))
        val unshelve = Triple("Unshelve TASK-7", "c:unshelve", CommandAction.Shelve(open.key, shelved = true))
        val shelved = listOf(open.copy(shelved = true), sessions[1])
        for (query in listOf("shelve task-7", "park")) assertEquals(listOf(shelve), found(query, sessions), query)
        for (query in listOf("unshelve", "park")) assertEquals(listOf(unshelve), found(query, shelved), query)
    }

    @Test
    fun `nothing is to be shelved without an open session, or with one that can't be`() {
        val own = row("7", "Repair").copy(shelved = false)
        val far = row("8", "Far")
        fun offered(selected: SessionKey?) =
            listOf("shelve", "park").flatMap { rows(it, listOf(own, far), CommandAvailability(selected = selected)) }.any { it.action is CommandAction.Shelve }
        assertTrue(offered(own.key))
        assertFalse(offered(null))
        assertFalse(offered(far.key), "on a connected machine")
        assertFalse(offered(SessionKey(server, "gone")))
        assertFalse(offered(SessionKey(other, "7")))
    }

    @Test
    fun `a pinned shelve shows only while the open session isn't shelved`() {
        val open = row("7", "Repair").copy(shelved = false)
        fun pinned(session: CommandSession, selected: SessionKey?) =
            groups("", listOf(session), CommandAvailability(selected = selected), listOf("c:shelve", "c:unshelve")).filter { it.kind == Kind.Pinned }.flatMap { it.rows }.map { it.key }
        assertEquals(listOf("c:shelve"), pinned(open, open.key))
        assertEquals(listOf("c:unshelve"), pinned(open.copy(shelved = true), open.key))
        assertEquals(emptyList(), pinned(open, null))
    }

    @Test
    fun `a task number finds the session before the command that starts with it`() {
        val german = CommandBar { words -> (words as Words.Key).let { if (it.id == R.string.commandbar_cmd_shelve) "${(it.arguments[0] as Words.Plain).text} zurückstellen" else "#" } }
        val open = row("71", "Repair").copy(shelved = false)
        for (query in listOf("TASK", "TASK-7", "TASK-71")) {
            val groups = german.groups(query, listOf(open, row("72", "Other").copy(shelved = false)), chips, CommandAvailability(selected = open.key))
            assertEquals(listOf(Kind.Sessions, Kind.Commands), groups.map { it.kind }, query)
        }
    }

    @Test
    fun `commands have a fixed order, one id each and a group of their own`() {
        // Every label has an e, and none of the sessions does.
        val sessions = listOf(row("1", "x", repo = "x", needsYou = true), row("2", "x", repo = "x").copy(shelved = false))
        val availability = CommandAvailability(newTask = true, selected = sessions[1].key)
        val groups = groups("e", sessions, availability)
        val commands = groups.single { it.kind == Kind.Commands }.rows
        assertEquals(setOf("c:newTask", "c:nextNeedsYou", "c:servers", "c:shelve"), commands.map { it.key }.toSet())
        assertEquals(4, commands.size)
        assertEquals(groups, groups("e", sessions, availability))
        assertTrue(groups.filter { it.kind != Kind.Commands }.flatMap { it.rows }.none { it.key.startsWith("c:") })
    }
}
