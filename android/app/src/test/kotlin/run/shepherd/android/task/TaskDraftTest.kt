package run.shepherd.android.task

import android.content.SharedPreferences
import java.io.File
import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.ShepherdJson

/** Only strings. */
class FakePreferences : SharedPreferences {
    val values = mutableMapOf<String, String>()

    override fun getAll() = values

    override fun getString(key: String, default: String?) = values[key] ?: default

    override fun contains(key: String) = key in values

    override fun edit() =
        object : SharedPreferences.Editor {
            override fun putString(key: String, value: String?) = apply { values[key] = value!! }

            override fun remove(key: String) = apply { values -= key }

            override fun clear() = apply { values.clear() }

            override fun commit() = true

            override fun apply() = Unit

            override fun putStringSet(key: String, set: Set<String>?) = TODO()

            override fun putInt(key: String, value: Int) = TODO()

            override fun putLong(key: String, value: Long) = TODO()

            override fun putFloat(key: String, value: Float) = TODO()

            override fun putBoolean(key: String, value: Boolean) = TODO()
        }

    override fun getStringSet(key: String, default: Set<String>?) = TODO()

    override fun getInt(key: String, default: Int) = TODO()

    override fun getLong(key: String, default: Long) = TODO()

    override fun getFloat(key: String, default: Float) = TODO()

    override fun getBoolean(key: String, default: Boolean) = TODO()

    override fun registerOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = TODO()

    override fun unregisterOnSharedPreferenceChangeListener(l: SharedPreferences.OnSharedPreferenceChangeListener?) = TODO()
}

class TaskDraftTest {
    @get:Rule val folder = TemporaryFolder()

    private val issue = LinkedIssue(IssueRef(number = 7, url = "https://x/7", title = "Fix it", body = "now"), "Work on issue #7")
    private val run = RunSelection(AgentProvider.claude, "opus", "high")

    private fun request(draft: TaskDraft, run: RunSelection = this.run, force: Boolean = false) =
        draft.request("/repos/a", "main", run, force)

    @Test
    fun `what wasn't picked isn't sent`() {
        val request = request(TaskDraft(prompt = " do it \n"), RunSelection(AgentProvider.claude, "default", "default"))
        assertEquals(
            """{"repoPath":"/repos/a","baseBranch":"main","prompt":"do it","agentProvider":"claude"}""",
            ShepherdJson.encodeToString(request),
        )
        assertNull(request(TaskDraft(prompt = "x"), RunSelection(null, null, null)).agentProvider)
    }

    @Test
    fun `picks are sent, turned off ones too`() {
        val request = request(TaskDraft(prompt = "x", planGate = false, autopilot = true), force = true)
        assertEquals("opus" to Effort.high, request.model to request.effort)
        assertEquals(false to true, request.planGateEnabled to request.autopilotEnabled)
        assertEquals(true, request.force)
    }

    @Test
    fun `a sandbox is sent as far as the mode allows it`() {
        val draft = TaskDraft(prompt = "x", sandboxProfile = SandboxProfile.autonomous)
        assertEquals(SandboxProfile.autonomous, request(draft).sandboxProfile)
        assertEquals(SandboxProfile.standard, request(draft.copy(mode = TaskMode.Research)).sandboxProfile)
        assertEquals(Effort.low, request(draft, run.copy(executionEffort = "low")).executionEffort)
        assertNull(request(draft, run.copy(executionEffort = "default")).executionEffort)
    }

    @Test
    fun `an issue speaks for an empty prompt only`() {
        assertEquals("Work on issue #7", request(TaskDraft(issue = issue)).prompt)
        val written = request(TaskDraft(prompt = "only the first half", issue = issue))
        assertEquals("only the first half" to 7L, written.prompt to written.issueRef?.number)
    }

    @Test
    fun `every sent file has its name`() {
        val files = listOf(Attachment("1", "a.png", path = "/s/1.png"), Attachment("2", "b.mov"), Attachment("3", "c.txt", path = "/s/3.txt"))
        val request = request(TaskDraft(prompt = "x", attachments = files))
        assertEquals(listOf("/s/1.png", "/s/3.txt"), request.images)
        assertEquals(listOf("a.png", "c.txt"), request.attachmentNames)
    }

    @Test
    fun `a draft survives a restart, its unanswered attempt included`() {
        val preferences = FakePreferences()
        val server = UUID.randomUUID()
        val draft =
            TaskDraft("text", "/repos/a", true, "dev", issue, AgentProvider.codex, "gpt-5.5", "low", true, false,
                listOf(Attachment("1", "a.png", "image/png", 5, true, "/s/1", 9)))
        val sent = draft.copy(attempt = Attempt("key", "spawn", request(draft)))
        SavedDrafts(preferences, folder.root).save(server, sent, durable = true)
        val after = SavedDrafts(preferences, folder.root)
        assertEquals(sent, after.load(server))
        assertEquals(TaskDraft(), after.load(UUID.randomUUID()))
        val file = File(after.files(server).apply { mkdirs() }, "1").apply { writeText("x") }
        after.forget(server)
        assertEquals(TaskDraft(), after.load(server))
        assertFalse(file.exists())
    }

    @Test
    fun `a draft this version can't read is dropped`() {
        val preferences = FakePreferences()
        val server = UUID.randomUUID()
        preferences.values[server.toString()] = """{"prompt":{}}"""
        assertEquals(TaskDraft(), SavedDrafts(preferences, folder.root).load(server))
    }

    @Test
    fun `only something written, linked or attached is worth keeping`() {
        assertFalse(TaskDraft(prompt = "  ", repo = "/repos/a", model = "opus").hasContent)
        assertTrue(TaskDraft(issue = issue).hasContent)
        assertTrue(TaskDraft(attachments = listOf(Attachment("1"))).hasContent)
    }

    private fun TaskDraft.sent() = request("/repos/a", "main", RunSelection(AgentProvider.claude, null, null), force = false)

    @Test
    fun `each mode says what the task is for, and only code is guarded`() {
        for (mode in TaskMode.entries) for (picked in listOf(null, true, false)) {
            val sent = TaskDraft("do it", mode = mode, planGate = picked, autopilot = picked).sent()
            assertEquals(
                listOf(mode == TaskMode.Research, mode == TaskMode.Epic, mode == TaskMode.Plain),
                listOf(sent.research, sent.epicAuthoring, sent.plain).map { it == true },
            )
            val guard = if (mode == TaskMode.Code) picked else false
            assertEquals(guard to guard, sent.planGateEnabled to sent.autopilotEnabled)
        }
    }

    @Test
    fun `a design command is plain until the operator picks, and the guards stay picked`() {
        val design = TaskDraft(" /design layout", planGate = true)
        assertEquals(TaskMode.Plain, design.taskMode)
        assertEquals(true to false, design.sent().run { plain to planGateEnabled })
        assertEquals(TaskMode.Code, design.copy(mode = TaskMode.Code).taskMode)
        assertEquals(TaskMode.Code, TaskDraft("/designer").taskMode)
        assertEquals(true to null, design.copy(prompt = "implement the layout").sent().run { planGateEnabled to autopilotEnabled })
    }

    @Test
    fun `a draft of the version before still loads`() {
        val old = """{"prompt":"half a thought","repo":"/repos/a","planGate":true,"attempt":{"key":"k","spawnId":"s",
            "request":{"repoPath":"/repos/a","baseBranch":"main","prompt":"half a thought"}}}"""
        val draft = ShepherdJson.decodeFromString<TaskDraft>(old)
        assertEquals("half a thought" to "k", draft.prompt to draft.attempt?.key)
        assertEquals(List(7) { null }, draft.run { listOf(mode, target, requirements, versions, sandboxProfile, executionEffort, command) })
    }

    @Test
    fun `a machine of unknown platform survives saving`() {
        val server = UUID.randomUUID()
        val drafts = SavedDrafts(FakePreferences(), folder.root)
        val draft = TaskDraft("do it", target = SessionHost("m1", "Studio", InstancePlatform.unknown_default_open_api))
        drafts.save(server, draft)
        assertEquals(draft, drafts.load(server))
    }
}
