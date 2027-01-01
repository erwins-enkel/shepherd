package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.ExperimentRole
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.machines.mac
import run.shepherd.android.server.FeedState
import run.shepherd.android.task.repoConfig

/** The cases of `ActionRulesTests.swift` and the menu cases of `IOSSessionActionsTests.swift`. */
class ActionRulesTest {
    private val idle = session()

    private fun offers(action: SessionAction, at: ActionSituation) = action in ActionRules.offered(at)

    private fun offers(action: SessionAction, session: Session) = offers(action, situation(session))

    private fun at(status: SessionStatus) = session(status = status)

    @Test
    fun `stop follows the status shown`() {
        assertTrue(offers(SessionAction.Stop, at(SessionStatus.running)))
        assertFalse(offers(SessionAction.Stop, idle))
        assertFalse(offers(SessionAction.Stop, at(SessionStatus.running).copy(terminal = true)))
        val blocked = at(SessionStatus.blocked)
        assertFalse(offers(SessionAction.Stop, blocked))
        val feed = FeedState(HerdData(listOf(blocked), workingBlocked = mapOf("s1" to true)), loaded = true, live = true)
        assertTrue(offers(SessionAction.Stop, ActionSituation.of(feed, "s1", NOW)!!))
        assertNull(ActionSituation.of(feed, "gone", NOW))
    }

    @Test
    fun `resume needs a conversation and a parked session`() {
        assertTrue(offers(SessionAction.Resume, idle))
        assertTrue(offers(SessionAction.Resume, at(SessionStatus.done)))
        assertFalse(offers(SessionAction.Resume, at(SessionStatus.running)))
        assertFalse(offers(SessionAction.Resume, at(SessionStatus.blocked)))
        assertFalse(offers(SessionAction.Resume, idle.copy(claudeSessionId = "")))
        assertTrue(offers(SessionAction.Resume, idle.copy(claudeSessionId = "", agentProvider = codex)))
        assertFalse(offers(SessionAction.Resume, idle.copy(terminal = true)))
    }

    @Test
    fun `relaunch is only for work still in flight`() {
        assertTrue(offers(SessionAction.Relaunch, idle))
        assertFalse(offers(SessionAction.Relaunch, idle.copy(terminal = true)))
        assertFalse(offers(SessionAction.Relaunch, idle.copy(readyToMerge = true)))
        assertFalse(offers(SessionAction.Relaunch, idle.copy(autopilotComplete = true)))
        assertFalse(offers(SessionAction.Relaunch, situation(idle, git(PrState.merged))))
        assertFalse(offers(SessionAction.Relaunch, idle.copy(mergingSince = NOW - 1_000)))
        assertTrue(offers(SessionAction.Relaunch, idle.copy(mergingSince = NOW - HerdPartition.MERGING_WINDOW_MS - 1)))
    }

    @Test
    fun `continue with another agent follows relaunch, except in a comparison`() {
        assertTrue(offers(SessionAction.ContinueWith, idle))
        assertFalse(offers(SessionAction.ContinueWith, idle.copy(readyToMerge = true)))
        assertFalse(offers(SessionAction.ContinueWith, idle.copy(experimentRole = ExperimentRole.comparison)))
    }

    @Test
    fun `only a session that ran confined can be relaunched as trusted`() {
        assertFalse(offers(SessionAction.RelaunchTrusted, idle))
        assertFalse(offers(SessionAction.RelaunchTrusted, idle.copy(sandboxApplied = SandboxProfile.trusted)))
        val confined = idle.copy(sandboxApplied = SandboxProfile.standard)
        assertTrue(offers(SessionAction.RelaunchTrusted, confined))
        assertTrue(offers(SessionAction.RelaunchTrusted, idle.copy(sandboxApplied = SandboxProfile.autonomous)))
        assertFalse(offers(SessionAction.RelaunchTrusted, confined.copy(agentProvider = codex)))
        assertFalse(offers(SessionAction.RelaunchTrusted, confined.copy(readyToMerge = true)))
    }

    @Test
    fun `ready needs a settled agent and an open pull request, or takes it back`() {
        val open = git()
        assertFalse(offers(SessionAction.Ready, idle))
        assertTrue(offers(SessionAction.Ready, situation(idle, open)))
        assertTrue(offers(SessionAction.Ready, situation(at(SessionStatus.done), open)))
        assertTrue(offers(SessionAction.Ready, idle.copy(readyToMerge = true)))
        for (status in listOf(SessionStatus.running, SessionStatus.blocked))
            assertFalse(offers(SessionAction.Ready, situation(at(status).copy(readyToMerge = true), open)))
        assertFalse(offers(SessionAction.Ready, situation(idle.copy(terminal = true), open)))
        assertFalse(offers(SessionAction.Ready, situation(idle, git(PrState.closed))))
    }

    @Test
    fun `every live session can be renamed, amended and ended, an archived or stale one nothing`() {
        val always = listOf(SessionAction.Rename, SessionAction.Amend, SessionAction.Recap, SessionAction.End)
        for (status in listOf(SessionStatus.running, SessionStatus.blocked, SessionStatus.idle, SessionStatus.done))
            assertTrue(ActionRules.offered(situation(at(status))).containsAll(always))
        assertEquals(emptyList(), ActionRules.offered(situation(at(SessionStatus.archived))))
        assertEquals(emptyList(), ActionRules.offered(situation(live = false)))
    }

    @Test
    fun `any session of the server itself can be shelved and unshelved`() {
        for (session in SessionStatus.entries.filter { it != SessionStatus.archived }.map(::at) + idle.copy(terminal = true)) {
            assertTrue(offers(SessionAction.Shelve, session))
            assertTrue(offers(SessionAction.Shelve, session.copy(shelved = true)))
            assertFalse(offers(SessionAction.Shelve, session.copy(host = mac)), "the server doesn't pass it on")
        }
        assertFalse(offers(SessionAction.Shelve, at(SessionStatus.archived)))
        assertFalse(offers(SessionAction.Shelve, situation(live = false)))
    }

    @Test
    fun `a card offers the quick ones`() {
        assertEquals(
            listOf(SessionAction.Resume, SessionAction.Shelve, SessionAction.Ready, SessionAction.End),
            ActionRules.quick(situation(idle, git())),
        )
        assertEquals(listOf(SessionAction.Stop, SessionAction.Shelve, SessionAction.End), ActionRules.quick(situation(at(SessionStatus.running))))
    }

    private val repo = repoConfig(autopilot = true)

    @Test
    fun `the switches show the session's setting over the repo's`() {
        assertEquals(Switch(true, inherited = true), ActionRules.autopilot(situation(), repo))
        assertEquals(Switch(false, inherited = true), ActionRules.autoMerge(situation(), repo))
        val own = situation(idle.copy(autopilotEnabled = false, autoMergeEnabled = true))
        assertEquals(Switch(false, inherited = false), ActionRules.autopilot(own, repo))
        assertEquals(Switch(true, inherited = false), ActionRules.autoMerge(own, null))
        assertEquals(Switch(null, inherited = true), ActionRules.autopilot(situation(), null))
    }

    @Test
    fun `a session the server never drives or merges by itself has no switch`() {
        for (session in listOf(idle.copy(terminal = true), idle.copy(operatorAssistant = true), at(SessionStatus.archived)))
            assertNull(ActionRules.autopilot(situation(session), repo))
        assertNull(ActionRules.autopilot(situation(live = false), repo))
        val driven =
            listOf(
                idle.copy(epicParent = 1),
                idle.copy(baseBranch = "epic/12-android"),
                idle.copy(agentProvider = codex, isolated = false),
            )
        for (session in driven) {
            assertNull(ActionRules.autoMerge(situation(session), repo))
            assertEquals(true, ActionRules.autopilot(situation(session), repo)?.on)
        }
        assertNull(ActionRules.autoMerge(situation(), repo.copy(draftMode = true)))
        assertEquals(false, ActionRules.autoMerge(situation(idle.copy(agentProvider = codex)), repo)?.on)
    }
}
