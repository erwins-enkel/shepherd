package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.EpicChildArchivedReview
import run.shepherd.android.api.models.EpicChildElsewhere
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicMode
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words

/** The rules in `IOSEpicControlTests.swift` and `IOSEpicGroupingTests.swift`. */
class EpicRulesTest {
    @Test
    fun `actions follow the run, its mode and what is ready`() {
        val epic = epic193()
        assertEquals(listOf(EpicRules.Action.Pause, EpicRules.Action.Approve), EpicRules.actions(epic))
        assertEquals(listOf(EpicRules.Action.Pause), EpicRules.actions(epic193(mode = EpicMode.auto)))
        assertEquals(listOf(EpicRules.Action.Pause), EpicRules.actions(epic.copy(children = epic.children.filterNot { it.isReady })))
        assertEquals(listOf(EpicRules.Action.Resume), EpicRules.actions(epic193(EpicRunStatus.paused)))
        assertEquals(emptyList(), EpicRules.actions(epic193(EpicRunStatus.idle)))
        assertEquals(emptyList(), EpicRules.actions(epic193(EpicRunStatus.unknown_default_open_api)))
    }

    @Test
    fun `only a child nobody has can be started, with its issue attached`() {
        assertEquals(listOf<Long>(188, 190, 192), epic193().children.filter(EpicRules::canStart).map { it.number })
        val ready = epic193().children.first { it.number == 188L }
        assertEquals(false, EpicRules.canStart(ready.copy(sessionId = "existing")))
        assertEquals(false, EpicRules.canStart(ready.copy(elsewhere = EpicChildElsewhere(studio, null, null))))
        val issue = EpicRules.issue(ready)
        assertEquals(listOf(188L, ready.title, ready.body, ready.url), listOf(issue.number, issue.title, issue.body, issue.url))
    }

    @Test
    fun `links replace only the end of the issue's address`() {
        val epic = epic193()
        assertEquals("https://github.com/team/calendar/issues/193", EpicRules.parentUrl(epic))
        assertEquals("https://forge/epic", EpicRules.parentUrl(epic.copy(parentUrl = "https://forge/epic")))
        assertNull(EpicRules.parentUrl(epic.copy(children = emptyList(), parentUrl = "javascript:alert(1)")))
        assertEquals("https://github.com/team/calendar/pull/211", EpicRules.prUrl(epic.children.first { it.number == 191L }))
        assertNull(EpicRules.prUrl(epic.children.first()))
        val base = "https://github.com/team/calendar"
        for (url in listOf("", base, "$base/pull/1", "javascript:alert(1)", "/issues/1", "$base/issues/no", "https://a b/issues/1"))
            assertNull(EpicRules.forgeUrl(url, "issues", 193), url)
        assertEquals("$base/pull/211", EpicRules.forgeUrl("$base/issues/188?x=1#body", "pull", 211))
    }

    @Test
    fun `a child opens the session it names, then that of its issue, and never one elsewhere`() {
        val members =
            listOf(
                session("replacement", repo = "/repos/app").copy(epicParent = 100, issueNumber = 101),
                session("a", repo = "/repos/app").copy(epicParent = 100, issueNumber = 999),
            )
        val running = child(101, state = EpicChildState.running, session = "a")
        val own = assertNotNull(EpicRules.session(running, "/repos/app", members))
        assertEquals("a", own.id)
        assertEquals("TASK-a", EpicRules.task(running, own))
        val stale = running.copy(sessionId = "stale")
        val other = assertNotNull(EpicRules.session(stale, "/repos/app", members))
        assertEquals("replacement", other.id)
        assertNull(EpicRules.task(stale, other), "an issue number alone confirms no task")
        assertNull(EpicRules.task(running.copy(state = EpicChildState.ready), own))
        assertNull(EpicRules.session(running.copy(number = 888, sessionId = null), "/repos/app", members))
        assertNull(EpicRules.session(running.copy(elsewhere = EpicChildElsewhere(studio, "a", null)), "/repos/app", members))
    }

    @Test
    fun `a child's session is found without a note of its epic`() {
        val routed = session("routed", repo = "/repos/target").copy(issueNumber = 101)
        val running = child(101, state = EpicChildState.running, session = "routed")
        assertEquals("routed", EpicRules.session(running, "/repos/app", listOf(routed))?.id, "also in another repository")
        assertEquals("TASK-routed", EpicRules.task(running, routed))
        val claimed = child(102, state = EpicChildState.inMinusReview)
        val byHand = session("by-hand", repo = "/repos/app").copy(issueNumber = 102)
        val ended = session("ended", SessionStatus.archived, "/repos/app").copy(issueNumber = 102)
        val foreign = session("foreign", repo = "/repos/other").copy(issueNumber = 102)
        assertEquals("by-hand", EpicRules.session(claimed, "/repos/app", listOf(ended, foreign, byHand))?.id)
        assertNull(EpicRules.session(claimed, "/repos/app", listOf(ended, foreign)))
    }

    @Test
    fun `open pull requests stay when their session ended`() {
        fun reviewed(number: Long, url: String = "https://github.com/o/r/pull/9", state: EpicChildState = EpicChildState.inMinusReview) =
            child(number, state = state).copy(archivedReview = EpicChildArchivedReview(number + 800, url))
        val epic =
            epic(
                listOf(
                    reviewed(101),
                    reviewed(102),
                    reviewed(103, state = EpicChildState.merged),
                    child(104, state = EpicChildState.inMinusReview).copy(retiredPrNumber = 904),
                    reviewed(106, "javascript:alert(1)"),
                ),
                EpicKey("/repos/app", 100),
            )
        fun listed(issue: Long, repo: String, status: SessionStatus = SessionStatus.idle) =
            session("s$issue$repo", status, repo).copy(issueNumber = issue)
        val sessions = listOf(listed(101, "/repos/app", SessionStatus.archived), listed(102, "/repos/app"), listed(101, "/repos/other"))
        val first = ArchivedReview(101, "Child 101", 901, "https://github.com/o/r/pull/9")
        assertEquals(listOf(first, ArchivedReview(106, "Child 106", 906, null)), EpicRules.archivedReviews(epic, sessions))
        assertEquals(listOf<Long>(101, 102, 106), EpicRules.archivedReviews(epic, emptyList()).map { it.issue })
    }

    @Test
    fun `machines are a choice only when there is another one`() {
        val here = SessionHost("self", "Server", InstancePlatform.linux)
        assertEquals(emptyList(), EpicRules.machines(listOf(here), null, emptyList()))
        val connected = EpicRules.machines(listOf(here, studio), null, emptyList())
        assertEquals(listOf(null, "self", studio.instanceId), connected.map { it.id })
        assertEquals(
            listOf(
                words(R.string.newtask_runon_auto),
                words(R.string.epic_machine_here, "Server"),
                words(R.string.newtask_runon_machine, "Studio", "macOS"),
            ),
            connected.map { it.label },
        )
        assertEquals(3, EpicRules.machines(listOf(here, studio), studio.instanceId, emptyList()).size)
        val offline = EpicRules.machines(listOf(here), studio.instanceId, listOf(studio))
        assertEquals(MachineOption(studio.instanceId, words(R.string.epic_machine_offline, "Studio")), offline.last())
        val unknown = EpicRules.machines(emptyList(), "abcdef123456", emptyList())
        assertEquals(words(R.string.epic_machine_offline, "abcdef12"), unknown.last().label)
    }

    private val run = epic193().run
    private val settings = EpicSettings(run)

    private fun EpicSettings.save() = patch(run, start = false, running = false)

    @Test
    fun `unchanged settings send nothing but the start`() {
        for (before in listOf(run, run.copy(agentProvider = null, model = null, effort = null, machine = "mac"))) {
            assertEquals(EpicRunPatch(), EpicSettings(before).patch(before, start = false, running = true))
            assertEquals(
                EpicRunPatch(status = EpicRunPatch.Status.running),
                EpicSettings(before).patch(before, start = true, running = false),
            )
        }
    }

    @Test
    fun `only what changed is sent, and what is cleared as null`() {
        assertEquals(EpicRunPatch(agentProvider = JsonPrimitive("codex")), settings.copy(provider = AgentProvider.codex).save())
        assertEquals(EpicRunPatch(model = JsonPrimitive("sonnet")), settings.copy(model = "sonnet").save())
        assertEquals(EpicRunPatch(effort = JsonPrimitive("low")), settings.copy(effort = "low").save())
        assertEquals(EpicRunPatch(mode = EpicRunPatch.Mode.auto), settings.copy(mode = EpicRunPatch.Mode.auto).save())
        assertEquals(EpicRunPatch(machine = JsonPrimitive("mac")), settings.copy(machine = "mac").save())
        assertEquals(EpicRunPatch(model = JsonNull), settings.copy(model = null).save())
        assertEquals(
            EpicRunPatch(agentProvider = JsonNull, model = JsonNull, effort = JsonNull),
            settings.copy(provider = null).fitting(false).save(),
        )
        val stored = run.copy(machine = "mac")
        assertEquals(EpicRunPatch(machine = JsonNull), EpicSettings(stored).copy(machine = null).patch(stored, false, false))
    }

    @Test
    fun `the ceiling can be lifted only for a run`() {
        val lifted = settings.copy(ignoreCeiling = true)
        assertEquals(EpicRunPatch(), lifted.save())
        assertEquals(EpicRunPatch(ignoreUsageCeiling = true), lifted.patch(run, start = false, running = true))
        assertEquals(true, lifted.patch(run, start = true, running = false).ignoreUsageCeiling)
    }

    @Test
    fun `a model or effort the CLI doesn't have is inherited`() {
        val codex = settings.copy(provider = AgentProvider.codex).fitting(false)
        assertNull(codex.model)
        assertEquals("ultra", codex.copy(model = "gpt-6-sol", effort = "ultra").fitting(false).effort)
        assertNull(codex.copy(model = "gpt-5.5", effort = "ultra").fitting(false).effort)
        assertNull(settings.copy(model = "claude-mythos-5-2").fitting(false).model)
        assertEquals("claude-mythos-5-2", settings.copy(model = "claude-mythos-5-2").fitting(true).model)
    }

    @Test
    fun `a chip says who leads, and a hold that it doesn't get on`() {
        assertEquals(words(R.string.epic_role_leading), EpicText.run(epic193(), held = false))
        assertEquals(words(R.string.native_ios_epic_paused), EpicText.run(epic193(), held = true))
        assertEquals(words(R.string.native_ios_epic_paused), EpicText.run(epic193(EpicRunStatus.paused), held = false))
        assertNull(EpicText.run(epic193(EpicRunStatus.idle), held = false))
    }
}
