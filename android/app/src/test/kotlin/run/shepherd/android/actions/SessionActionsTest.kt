package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.RelaunchRequest
import run.shepherd.android.api.models.RelaunchResult
import run.shepherd.android.api.models.RenameResult
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.SessionLaunchMetadata
import run.shepherd.android.api.models.SessionLaunchMetadataSubmittedChoices
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.machines.mac
import run.shepherd.android.server.Written
import run.shepherd.android.task.repoConfig

/** The cases of `IOSSessionActionsTests.swift` besides ending a session and continuing it. */
@OptIn(ExperimentalCoroutinesApi::class)
class SessionActionsTest {
    private val idle = session()
    private val running = session(status = SessionStatus.running)

    private fun TestScope.does(bench: Bench, action: SessionAction): Feedback? {
        bench.actions.choose(action)
        advanceUntilIdle()
        return bench.actions.feedback
    }

    private fun TestScope.submit(bench: Bench): Feedback? {
        bench.actions.submit()
        advanceUntilIdle()
        return bench.actions.feedback
    }

    private fun done(text: Words) = Feedback(text, Feedback.Tone.Done)

    private fun failed(text: Words) = Feedback(text, Feedback.Tone.Failed)

    @Test
    fun `the quick actions say what they did`() = runTest {
        val bench = Bench(this, situation(running))
        assertEquals(done(words(R.string.cardmenu_stop_toast, idle.name)), does(bench, SessionAction.Stop))
        bench.now = situation(idle, git())
        assertEquals(done(words(R.string.native_actions_resumed, idle.name)), does(bench, SessionAction.Resume))
        assertEquals(done(words(R.string.native_actions_ready_on)), does(bench, SessionAction.Ready))
        bench.now = situation(idle.copy(readyToMerge = true))
        assertEquals(done(words(R.string.native_actions_ready_off)), does(bench, SessionAction.Ready))
        assertEquals(done(words(R.string.native_actions_recap_requested)), does(bench, SessionAction.Recap))
        assertEquals(listOf("stop", "resume", "ready true", "ready false", "recap"), bench.server.calls)
    }

    @Test
    fun `a failure says what failed and reads the list again`() = runTest {
        val bench = Bench(this, situation(running))
        bench.server.plain = Written.Refused(null, "no")
        assertEquals(failed(words(R.string.cardmenu_stop_failed, idle.name)), does(bench, SessionAction.Stop))
        bench.now = situation(idle, git())
        assertEquals(failed(words(R.string.cardmenu_resume_failed, idle.name)), does(bench, SessionAction.Resume))
        assertEquals(failed(words(R.string.native_actions_failed, "no")), does(bench, SessionAction.Ready))
        assertEquals(failed(words(R.string.recap_regenerate_failed)), does(bench, SessionAction.Recap))
        bench.server.plain = Written.Offline
        val offline = words(R.string.native_actions_failed, words(R.string.native_error_offline))
        assertEquals(failed(offline), does(bench, SessionAction.Resume))
        bench.server.plain = Written.Lost
        val lost = Feedback(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning)
        assertEquals(lost, does(bench, SessionAction.Resume))
        assertEquals(6, bench.refreshes)
        assertEquals(situation(idle, git()), bench.now)
    }

    @Test
    fun `shelving is silent unless it fails`() = runTest {
        val bench = Bench(this, situation(running))
        assertNull(does(bench, SessionAction.Shelve))
        bench.now = situation(running.copy(shelved = true))
        assertNull(does(bench, SessionAction.Shelve))
        assertEquals(listOf("shelve true", "shelve false"), bench.server.calls)
        bench.server.plain = Written.Refused(null, "no")
        assertEquals(failed(words(R.string.cardmenu_unshelve_failed, idle.name)), does(bench, SessionAction.Shelve))
        bench.now = situation(running)
        assertEquals(failed(words(R.string.cardmenu_shelve_failed, idle.name)), does(bench, SessionAction.Shelve))
    }

    @Test
    fun `nothing runs that isn't offered`() = runTest {
        for (now in listOf(situation(idle, git(), live = false), situation(session(status = SessionStatus.archived)), null)) {
            val bench = Bench(this, now)
            SessionAction.entries.forEach { does(bench, it) }
            bench.actions.submit()
            assertEquals(emptyList(), bench.server.calls)
            assertNull(bench.actions.sheet)
        }
        val bench = Bench(this, situation(idle))
        does(bench, SessionAction.Stop)
        assertEquals(emptyList(), bench.server.calls)
    }

    @Test
    fun `one action at a time`() = runTest {
        val bench = Bench(this, situation(running))
        bench.server.hold = CompletableDeferred()
        bench.actions.choose(SessionAction.Stop)
        runCurrent()
        assertTrue(bench.actions.busy)
        does(bench, SessionAction.Stop)
        does(bench, SessionAction.Rename)
        bench.actions.end.held()
        assertNull(bench.actions.sheet)
        assertEquals(listOf("stop"), bench.server.calls)
        bench.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertFalse(bench.actions.busy)
    }

    @Test
    fun `rename trims, tells a kept branch and keeps a refused name`() = runTest {
        val bench = Bench(this)
        does(bench, SessionAction.Rename)
        assertFalse(bench.actions.canSubmit)
        bench.actions.name = " \n "
        assertFalse(bench.actions.canSubmit)
        bench.actions.name = "  shorter  "
        assertEquals(done(words(R.string.toast_renamed, "shorter")), submit(bench))
        assertEquals("rename shorter", bench.server.calls.single())
        assertNull(bench.actions.sheet)

        bench.server.renamed = Written.Done(RenameResult(idle.copy(branch = "b"), branchRenamed = false))
        does(bench, SessionAction.Rename)
        bench.actions.name = "other"
        assertEquals(done(words(R.string.viewport_rename_branch_kept)), submit(bench))

        bench.server.renamed = Written.Refused(null, "name_taken")
        does(bench, SessionAction.Rename)
        bench.actions.name = "taken"
        assertEquals(failed(words(R.string.viewport_rename_name_taken)), submit(bench))
        assertEquals("taken" to ActionSheet.Rename, bench.actions.name to bench.actions.sheet)
        bench.server.renamed = Written.Refused(null, "boom")
        assertEquals(failed(words(R.string.viewport_rename_failed)), submit(bench))
    }

    @Test
    fun `an amendment is limited, says whether it arrived and survives a failure`() = runTest {
        val bench = Bench(this)
        does(bench, SessionAction.Amend)
        assertFalse(bench.actions.canSubmit)
        bench.actions.amendment = "😀".repeat(1_001)
        assertEquals(-2, bench.actions.amendmentRoom)
        assertFalse(bench.actions.canSubmit)
        bench.actions.amendment = "  Also Codex\nwith tests.  "
        assertEquals(done(words(R.string.amend_recorded_and_steered)), submit(bench))
        assertEquals("amend true Also Codex\nwith tests.", bench.server.calls.single())

        bench.server.steered = Written.Done(false)
        does(bench, SessionAction.Amend)
        bench.actions.amendment = "x"
        assertEquals(words(R.string.amend_recorded_not_steered), submit(bench)?.text)

        does(bench, SessionAction.Amend)
        bench.actions.amendment = "Keep this"
        bench.actions.steer = false
        bench.server.steered = Written.Refused(null, "no")
        assertEquals(failed(words(R.string.amend_failed)), submit(bench))
        assertEquals("Keep this", bench.actions.amendment)
        bench.server.steered = Written.Done(false)
        assertEquals(done(words(R.string.amend_recorded)), submit(bench))
    }

    private fun chosen(sandbox: SandboxProfile?): Session =
        idle.copy(launchMetadata = SessionLaunchMetadata(submittedChoices = SessionLaunchMetadataSubmittedChoices(sandbox)))

    @Test
    fun `a session that took the repo's sandbox says so with a null`() {
        fun choice(value: String) =
            ShepherdJson.decodeFromString<SessionLaunchMetadata>("""{"submittedChoices":{"sandboxProfile":$value}}""")
        assertEquals(chosen(null).launchMetadata, choice("null"))
        assertEquals(chosen(SandboxProfile.standard).launchMetadata, choice(""""standard""""))
    }

    @Test
    fun `relaunch asks first and sends only what changed`() = runTest {
        val bench = Bench(this, situation(chosen(SandboxProfile.standard)))
        does(bench, SessionAction.Relaunch)
        assertEquals(emptyList(), bench.server.calls)
        assertEquals(SandboxProfile.standard, bench.actions.relaunch?.sandbox)
        assertEquals(RelaunchRequest(), bench.actions.relaunch?.changes(bench.now!!.session))
        bench.actions.relaunch =
            bench.actions.relaunch?.copy(repo = "/repos/b", branch = " develop ", prompt = "Again", sandbox = SandboxProfile.autonomous)
        submit(bench)
        assertEquals(RelaunchRequest("/repos/b", "develop", "Again", sandboxProfile = SandboxProfile.autonomous), bench.server.relaunch)
        assertEquals(Departure.Replaced("s2"), bench.actions.departure)
        assertEquals(listOf<Pair<String, Feedback?>>("s2" to done(words(R.string.relaunch_done, "TASK-s2"))), bench.listed)
    }

    @Test
    fun `relaunch takes any prompt but a blank one`() = runTest {
        val long = "Aufgabe 🐑\n".repeat(8_001)
        val bench = Bench(this, situation(idle.copy(prompt = long)))
        does(bench, SessionAction.Relaunch)
        assertTrue(bench.actions.canSubmit)
        val form = bench.actions.relaunch!!
        for (blank in listOf(form.copy(prompt = " \n"), form.copy(branch = " "), form.copy(repo = ""))) {
            bench.actions.relaunch = blank
            assertFalse(bench.actions.canSubmit)
        }
        bench.actions.relaunch = form.copy(prompt = long + "Ende\n")
        submit(bench)
        assertEquals(long + "Ende\n", bench.server.relaunch?.prompt)
    }

    @Test
    fun `relaunch as trusted sends only that`() = runTest {
        val bench = Bench(this, situation(idle.copy(sandboxApplied = SandboxProfile.autonomous)))
        does(bench, SessionAction.RelaunchTrusted)
        assertEquals(ActionSheet.RelaunchTrusted, bench.actions.sheet)
        assertEquals(emptyList(), bench.server.calls)
        submit(bench)
        assertEquals(RelaunchRequest(sandboxProfile = SandboxProfile.trusted), bench.server.relaunch)
    }

    @Test
    fun `a relaunch that left the original or failed stays on it`() = runTest {
        val bench = Bench(this)
        bench.server.relaunched = Written.Done(RelaunchResult(session("s2"), archived = false))
        does(bench, SessionAction.Relaunch)
        assertEquals(Feedback(words(R.string.relaunch_archive_failed), Feedback.Tone.Warning), submit(bench))
        assertNull(bench.actions.departure)
        assertNull(bench.actions.sheet)
        val failures =
            mapOf(
                Written.Refused("in_progress", "busy") to words(R.string.relaunch_in_progress),
                Written.Refused("issue_unresolved", "gone") to words(R.string.relaunch_issue_unresolved),
                Written.Refused(null, "no space") to words(R.string.native_actions_failed, "no space"),
            )
        for ((answer, text) in failures) {
            bench.server.relaunched = answer
            does(bench, SessionAction.Relaunch)
            assertEquals(failed(text), submit(bench))
            assertEquals(ActionSheet.Relaunch, bench.actions.sheet)
        }
    }

    @Test
    fun `a switch sends the opposite and waits for the server`() = runTest {
        val bench = Bench(this)
        bench.actions.setAutopilot(true)
        advanceUntilIdle()
        assertEquals(emptyList(), bench.server.calls, "unknown")
        bench.server.config = repoConfig(autopilot = true)
        bench.actions.loadRepo()
        advanceUntilIdle()
        bench.actions.setAutopilot(false)
        advanceUntilIdle()
        assertEquals(Switch(true, inherited = true), bench.actions.autopilot)
        bench.now = situation(idle.copy(autopilotEnabled = false))
        assertEquals(Switch(false, inherited = false), bench.actions.autopilot)
        bench.server.plain = Written.Refused(null, "no")
        bench.actions.setAutoMerge(true)
        advanceUntilIdle()
        assertEquals(failed(words(R.string.android_automerge_failed)), bench.actions.feedback)
        assertEquals(listOf("autopilot false", "automerge true"), bench.server.calls)
    }

    @Test
    fun `PR Steward gets the fixes only where this server knows the rule`() = runTest {
        val bench = Bench(this)
        assertFalse(bench.actions.stewardDefers, "unknown")
        bench.server.config = repoConfig(stewardDefer = true)
        bench.actions.loadRepo()
        advanceUntilIdle()
        assertTrue(bench.actions.stewardDefers)
        bench.now = situation(idle.copy(host = SessionHost("m", "Mac", InstancePlatform.macos)))
        assertFalse(bench.actions.stewardDefers)
    }

    @Test
    fun `only the session's own screen is taken elsewhere, and not on a later visit`() = runTest {
        // Ended from the list.
        val listed = Bench(this)
        listed.actions.leave()
        listed.actions.end.held()
        advanceUntilIdle()
        assertEquals(listOf("archive"), listed.server.calls)
        listed.actions.enter()
        assertNull(listed.actions.departure)

        // Relaunched, and left before the answer.
        val left = Bench(this)
        left.server.hold = CompletableDeferred()
        does(left, SessionAction.Relaunch)
        left.actions.submit()
        runCurrent()
        left.actions.leave()
        left.server.hold?.complete(Unit)
        advanceUntilIdle()
        assertEquals("s2", left.listed.single().first)
        left.actions.enter()
        assertNull(left.actions.departure)

        // Left before the screen took it.
        val ended = Bench(this)
        ended.actions.end.held()
        advanceUntilIdle()
        assertEquals(Departure.Ended, ended.actions.departure)
        ended.actions.leave()
        assertNull(ended.actions.departure)
    }

    private val far = idle.copy(host = mac)

    @Test
    fun `a switch whose default nobody knows can be set both ways`() = runTest {
        val bench = Bench(this, situation(far))
        bench.server.config = repoConfig(autopilot = true)
        bench.actions.loadRepo()
        advanceUntilIdle()
        assertNull(bench.actions.autopilot?.on, "the default here isn't the machine's")
        bench.actions.setAutopilot(false)
        advanceUntilIdle()
        bench.actions.setAutoMerge(true)
        advanceUntilIdle()
        assertEquals(listOf("autopilot false", "automerge true"), bench.server.calls)
    }

    @Test
    fun `a machine that got nothing is what the refusal says`() = runTest {
        val bench = Bench(this, situation(far.copy(status = SessionStatus.running)))
        val why = words(R.string.remote_action_unreachable, "MacBook")
        bench.server.plain = Written.Refused("machine_unreachable", "x", notPassedOn = why)
        assertEquals(failed(why), does(bench, SessionAction.Stop))
    }
}
