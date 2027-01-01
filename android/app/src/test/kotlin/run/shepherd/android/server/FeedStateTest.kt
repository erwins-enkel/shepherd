package run.shepherd.android.server

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlinx.serialization.json.encodeToJsonElement
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.PrState
import run.shepherd.android.actions.CiRestartFailure
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionCiRestartFailedEvent
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.epics.EpicKey
import run.shepherd.android.epics.completedJson
import run.shepherd.android.epics.drain
import run.shepherd.android.epics.epic193
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.Reviewer
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.sessionJson
import run.shepherd.android.herd.verdict
import run.shepherd.android.machines.dispatchJson

/** The event cases of `SessionStoreTests.swift`, and what the web app's store does with the rest. */
class FeedStateTest {
    private val herd = HerdData(sessions = listOf(session("s1"), session("s2")))

    private fun HerdData.on(event: String, data: String) =
        after(StreamEvent.Frame("session:$event", ShepherdJson.parseToJsonElement(data)))

    private fun patched(event: String, fields: String, before: Session = session("s1")) =
        HerdData(listOf(before)).on(event, """{"id":"s1",$fields}""").sessions.single()

    private val gitJson = """{"state":"merged","checks":"success","deployConfigured":false}"""

    @Test
    fun `a new session is added once, at the end`() {
        val added = herd.on("new", sessionJson("s3"))
        assertEquals(listOf("s1", "s2", "s3"), added.sessions.map { it.id })
        assertSame(added, added.on("new", sessionJson("s3", name = "again")))
    }

    @Test
    fun `archiving removes a session and everything about it`() {
        val full =
            herd.copy(
                git = mapOf("s1" to git(), "s2" to git()),
                verdicts = mapOf("s1" to verdict()),
                criticRunning = setOf("s1"),
                planReviewRunning = mapOf("s1" to Reviewer()),
                workingBlocked = mapOf("s1" to true),
            )
        val left = full.on("archived", """{"id":"s1"}""")
        assertEquals(HerdData(listOf(session("s2")), git = mapOf("s2" to git())), left)
    }

    @Test
    fun `patches change only their own fields`() {
        assertEquals(SessionStatus.blocked, patched("status", """"status":"blocked"""").status)
        assertEquals(SessionStatus.unknown_default_open_api, patched("status", """"status":"hibernating"""").status)
        val renamed = patched("renamed", """"name":"new","branch":"b"""")
        assertEquals("new" to "b", renamed.name to renamed.branch)
        assertEquals(true, patched("ready", """"ready":true""").readyToMerge)
        assertEquals(true, patched("shelved", """"shelved":true""").shelved)
        assertEquals(false, patched("shelved", """"shelved":false""", session("s1").copy(shelved = true)).shelved)
        assertEquals(5L, patched("merging", """"since":5,"trainId":"t"""").mergingSince)
        assertEquals(1, patched("manual-steps", """"manualSteps":[{"text":"x"}]""").manualSteps.size)
        assertEquals(Session.HaltReason.error, patched("halt", """"haltReason":"error","haltedAt":1""").haltReason)
        val goal = patched("goal", """"goalCondition":"green","goalState":"held"""")
        assertEquals("green" to Session.GoalState.held, goal.goalCondition to goal.goalState)
        assertEquals(session("s1").copy(status = SessionStatus.done), patched("status", """"status":"done""""))
    }

    @Test
    fun `auto-merge follows its event, back to the repo default as well`() {
        assertEquals(true, patched("automerge", """"enabled":true""").autoMergeEnabled)
        assertNull(patched("automerge", """"enabled":null""", session("s1").copy(autoMergeEnabled = true)).autoMergeEnabled)
    }

    @Test
    fun `a field left out keeps its value, an explicit null clears it`() {
        val before = session("s1").copy(autopilotEnabled = true, autopilotQuestion = "which?")
        val kept = patched("autopilot", """"paused":true,"complete":false""", before)
        assertEquals(before.copy(autopilotPaused = true), kept)
        val cleared = patched("autopilot", """"paused":false,"complete":false,"question":null""", kept)
        assertNull(cleared.autopilotQuestion)
        assertEquals(true, cleared.autopilotEnabled)
        assertNull(patched("merging", """"since":null,"trainId":null""", before.copy(mergingSince = 5)).mergingSince)
    }

    @Test
    fun `a plan gate carries the phase only when it changed`() {
        val planning = HerdData(listOf(session("s1").copy(planPhase = Session.PlanPhase.planning)))
        val gate =
            """{"sessionId":"s1","planHash":"h","decision":"approved","summary":"","body":"","findings":[],
                "round":1,"cap":3,"approved":true,"plan":"","updatedAt":0}"""
        val approved = planning.on("plangate", """{"id":"s1","gate":$gate}""")
        assertEquals(true, approved.planGates["s1"]?.approved)
        assertEquals(Session.PlanPhase.planning, approved.sessions.single().planPhase)
        val going = approved.on("plangate", """{"id":"s1","planPhase":"executing"}""")
        assertEquals(Session.PlanPhase.executing, going.sessions.single().planPhase)
        assertEquals(approved.planGates, going.planGates)
        assertEquals(emptyMap(), going.on("plangate", """{"id":"s1","gate":null}""").planGates)
    }

    @Test
    fun `maps follow their events and forget on null`() {
        assertEquals(PrState.merged, herd.on("git", """{"id":"s1","git":$gitJson}""").git["s1"]?.state)
        val block = """{"shape":"menu","options":[],"tail":[]}"""
        val blocked = herd.on("block", """{"id":"s1","block":$block}""")
        assertEquals(setOf("s1"), blocked.blocks.keys)
        assertEquals(emptyMap(), blocked.on("block", """{"id":"s1","block":null}""").blocks)
        val working = herd.on("working-blocked", """{"id":"s1","working":true}""")
        assertEquals(mapOf("s1" to true), working.workingBlocked)
        val activity = """{"lastActivityTs":1,"summary":"Reading","recentTs":[],"recentErrTs":[]}"""
        assertEquals("Reading", herd.on("activity", """{"id":"s1","activity":$activity}""").activity["s1"]?.summary)
        val recap = """{"sessionId":"s1","state":"ready","headline":"Done","body":"","openItems":[],"updatedAt":1}"""
        assertEquals("Done", herd.on("recap", """{"id":"s1","recap":$recap}""").recaps["s1"]?.headline)
    }

    private val planGate =
        """{"sessionId":"s1","planHash":"h","decision":"error","summary":"","body":"","findings":[],
            "round":1,"cap":3,"approved":false,"plan":"","updatedAt":0}"""

    @Test
    fun `a running plan review names its reviewer until it ends or a verdict lands`() {
        val env = """"env":{"provider":"codex","model":"m","effort":"low"}"""
        val started = herd.on("plangate-reviewing", """{"id":"s1","reviewing":true}""")
        assertEquals(mapOf("s1" to Reviewer()), started.planReviewRunning)
        val named = started.on("plangate-reviewing", """{"id":"s1","reviewing":true,$env}""")
        assertEquals(mapOf("s1" to Reviewer(AgentProvider.codex, "m", "low")), named.planReviewRunning)
        assertEquals(named, named.on("plangate-reviewing", """{"id":"s1","reviewing":true}"""))
        assertEquals(emptyMap(), named.on("plangate-reviewing", """{"id":"s1","reviewing":false}""").planReviewRunning)
        assertEquals(emptyMap(), named.on("plangate", """{"id":"s1","gate":$planGate}""").planReviewRunning)
        assertEquals(named.planReviewRunning, named.on("plangate", """{"id":"s1","planPhase":"planning"}""").planReviewRunning)
    }

    @Test
    fun `a build queue follows its event once the queues were read`() {
        val step = """{"id":"a","title":"One","detail":"","status":"later","position":0}"""
        val frame =
            StreamEvent.Frame(
                "queue:update",
                ShepherdJson.parseToJsonElement("""{"sessionId":"s1","steps":[$step],"approved":true}"""),
            )
        assertNull(herd.after(frame).queues)
        val queue = herd.copy(queues = emptyMap()).after(frame).queues?.get("s1")
        assertEquals(true, queue?.approved)
        assertEquals("One", queue?.steps?.single()?.title)
        // The same queue again is news: it may have been something else in between.
        val again = herd.withQueues(emptyMap()).after(frame).after(frame)
        assertEquals(2, again.queueNews["s1"])
        assertEquals(3, again.withQueues(emptyMap()).queueNews["s1"])
    }

    @Test
    fun `a verdict ends the running review`() {
        val reviewing = herd.on("reviewing", """{"id":"s1","reviewing":true}""")
        assertEquals(setOf("s1"), reviewing.criticRunning)
        val cleared = reviewing.copy(verdicts = mapOf("s1" to verdict())).on("review", """{"id":"s1","review":null}""")
        assertEquals(emptySet(), cleared.criticRunning)
        assertEquals(emptyMap(), cleared.verdicts)
    }

    @Test
    fun `an acknowledgement of the manual steps comes with its event, and goes when steps are added`() {
        val acked = patched("manual-steps", """"manualSteps":[{"text":"x"}],"manualStepsAckedAt":5""")
        assertEquals(5, acked.manualStepsAckedAt)
        assertEquals(5, patched("manual-steps", """"manualSteps":[]""", acked).manualStepsAckedAt)
        assertNull(patched("manual-steps", """"manualSteps":[],"manualStepsAckedAt":null""", acked).manualStepsAckedAt)
    }

    @Test
    fun `artifacts are replaced as a whole`() {
        val artifact =
            """{"url":"https://claude.ai/artifact/a","title":"A","versions":1,"firstSeenAt":1,"updatedAt":1,"toolUseId":null}"""
        val shown = patched("artifacts", """"artifacts":[$artifact]""")
        assertEquals(listOf("A"), shown.artifacts?.map { it.title })
        assertEquals(emptyList(), patched("artifacts", """"artifacts":[]""", shown).artifacts)
    }

    private fun comment(id: String) =
        """{"id":"$id","kind":"ic","author":"r1","isBot":false,"body":"","createdAt":1,"status":"pending","sentAt":null,"sentBy":null}"""

    private fun HerdData.comments(ids: List<String>, paused: Boolean) =
        on("review-feedback", """{"id":"s1","pending":${ids.map(::comment)},"autoPaused":$paused}""")

    @Test
    fun `review comments are replaced as a whole, and a pause stays without one`() {
        val read = herd.copy(reviewComments = emptyMap())
        val two = read.comments(listOf("a", "b"), false)
        assertEquals(listOf("a", "b"), two.reviewComments?.get("s1")?.items?.map { it.id })
        assertEquals(listOf("b"), two.comments(listOf("b"), false).reviewComments?.get("s1")?.items?.map { it.id })
        assertEquals(emptyMap(), two.comments(emptyList(), false).reviewComments)
        assertEquals(true, two.comments(emptyList(), true).reviewComments?.get("s1")?.autoPaused)
    }

    @Test
    fun `what was never read doesn't look read because of one event`() {
        assertNull(herd.comments(listOf("a"), false).reviewComments)
        assertNull(herd.on("claude-alive", """{"id":"s1","claudeAlive":true}""").agentAlive)
        assertNull(herd.after(autoMerge("[]")).autoMerge)
    }

    private fun autoMerge(waiting: String) =
        StreamEvent.Frame(
            "automerge:status",
            ShepherdJson.parseToJsonElement(
                """{"repoPath":"/repos/a","enabled":true,"state":null,"detail":null,"sessionId":null,"waiting":$waiting}"""
            ),
        )

    @Test
    fun `the server's own merging is known by repository`() {
        val wait = """{"sessionId":"s1","code":"protected_paths","files":["a.yml"],"headSha":"h"}"""
        val waiting = herd.copy(autoMerge = emptyMap()).after(autoMerge("[$wait]"))
        assertEquals("h", waiting.autoMerge?.get("/repos/a")?.waiting?.single()?.headSha)
        assertEquals(emptyList(), waiting.after(autoMerge("[]")).autoMerge?.get("/repos/a")?.waiting)
        assertEquals(setOf("/repos/a"), waiting.pruned().autoMerge?.keys)
    }

    @Test
    fun `an agent's process follows its event`() {
        val gone = herd.copy(agentAlive = mapOf("s1" to true)).on("claude-alive", """{"id":"s1","claudeAlive":false,"liveness":"husk"}""")
        assertEquals(mapOf("s1" to false), gone.agentAlive)
    }

    @Test
    fun `each failed restart of CI is news of its own`() {
        val once = HerdData(listOf(session("s1"))).on("ci-restart-failed", """{"id":"s1","reason":"cancel"}""")
        assertEquals(CiRestartFailure(SessionCiRestartFailedEvent.Reason.cancel, 1), once.restartFailures["s1"])
        val twice = once.on("ci-restart-failed", """{"id":"s1","reason":"cancel"}""")
        assertEquals(2, twice.restartFailures["s1"]?.count)
    }

    @Test
    fun `unknown sessions and events change nothing`() {
        assertSame(herd, herd.on("status", """{"id":"gone","status":"running"}"""))
        assertSame(herd, herd.on("from-the-future", """{"id":"s1"}"""))
        assertSame(herd, herd.after(StreamEvent.Frame("usage:limits", ShepherdJson.parseToJsonElement("[]"))))
    }

    @Test
    fun `a frame that isn't what its name says is refused`() {
        for (data in listOf("[]", "{}", """{"id":"s1"}""", """{"id":"s1","status":{}}""", """{"id":"s1","status":null}"""))
            assertFailsWith<IllegalArgumentException>(data) { herd.on("status", data) }
    }

    @Test
    fun `pruning forgets sessions that aren't listed`() {
        val stray = herd.copy(git = mapOf("s1" to git(), "gone" to git()), criticRunning = setOf("gone"))
        assertEquals(herd.copy(git = mapOf("s1" to git())), stray.pruned())
    }

    private fun HerdData.epic(event: String, data: String) =
        after(StreamEvent.Frame("epic:$event", ShepherdJson.parseToJsonElement(data)))

    @Test
    fun `finished epics follow what the server announces`() {
        assertNull(HerdData().epic("completed", completedJson()).completedEpics, "never read is not one epic")
        val one = HerdData(completedEpics = emptyList()).epic("completed", completedJson())
        val two = one.epic("completed", completedJson(parent = 2))
        assertEquals(listOf(2L, 193L), two.completedEpics?.map { it.parentIssueNumber }, "the newest first")
        val gate = two.epic("landing-gate", completedJson(landing = """"landingReady":true,"""))
        assertEquals(listOf(null, true), gate.completedEpics?.map { it.landingReady })
        assertEquals(two, two.epic("landing-gate", completedJson(parent = 9)), "only one that is listed")
        val left = two.epic("completed-cleared", """{"repoPath":"/repos/a","parentIssueNumber":193}""")
        assertEquals(listOf(2L), left.completedEpics?.map { it.parentIssueNumber })
        assertEquals(two, two.epic("completed-cleared", """{"repoPath":"/repos/b","parentIssueNumber":193}"""))
    }

    @Test
    fun `an epic and what its repository does are replaced as a whole`() {
        val told = HerdData().epic("update", ShepherdJson.encodeToString(epic193()))
        assertEquals(epic193(), told.announcedEpics[EpicKey("/repos/calendar", 193)])
        fun drained(herd: HerdData) =
            herd.after(StreamEvent.Frame("drain:status", ShepherdJson.encodeToJsonElement(drain("usage")))).drain
        assertNull(drained(HerdData()))
        assertEquals("usage", drained(HerdData(drain = emptyMap()))?.get("/repos/calendar")?.reason)
    }

    @Test
    fun `a waiting task is listed until it is settled`() {
        fun HerdData.hears(json: String) = after(StreamEvent.Frame("remote:dispatch", ShepherdJson.parseToJsonElement(json)))
        val two = herd.hears(dispatchJson()).hears(dispatchJson("d2", "unknown", null))
        assertEquals(listOf("d1", "d2"), two.dispatches.map { it.id })
        val back = two.hears(dispatchJson(readiness = """{"state":"ready"}"""))
        assertEquals(listOf("ready", null), back.dispatches.map { it.readiness?.state?.value })
        assertSame(back, back.hears(dispatchJson("d9", "started", null)), "one that was never listed changes nothing")
        val settled = back.hears(dispatchJson(state = "started", readiness = null))
        assertEquals(listOf("d2") to "d1", settled.dispatches.map { it.id } to settled.settledDispatch?.id)
    }

    @Test
    fun `a waiting task is no session of the machine it names`() {
        val known = Known(herd).after(StreamEvent.Frame("remote:dispatch", ShepherdJson.parseToJsonElement(dispatchJson())))
        assertEquals(emptyMap(), known.machines)
        assertEquals(listOf("d1"), known.herd.dispatches.map { it.id })
    }
}
