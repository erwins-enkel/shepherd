package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.machines.MAC
import run.shepherd.android.machines.derivation
import run.shepherd.android.machines.mac
import run.shepherd.android.machines.previewOf
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** `RunOnModelTests.swift`. What of it is about the start is in [NewTaskTest]. */
@OptIn(ExperimentalCoroutinesApi::class)
class RunOnTest {
    private class Server : MachineServer {
        var onPreview: suspend (PlacementRequest) -> PlacementPreview? = { previewOf() }
        var onDerive: suspend (RequirementsDeriveRequest) -> RequirementsDerivation = { derivation("""{"status":"derived","requirements":["xcode"]}""") }
        val previews = mutableListOf<PlacementRequest>()
        val derives = mutableListOf<RequirementsDeriveRequest>()

        override suspend fun preview(request: PlacementRequest) = onPreview(request.also { previews += it })

        override suspend fun derive(request: RequirementsDeriveRequest) = onDerive(request.also { derives += it })
    }

    private val server = Server()
    private val down: suspend (Any) -> Nothing = { throw ServerProblemException(ServerProblem.Unreachable) }
    private val fix = TaskDraft("Fix the Xcode build", "/repos/a")

    private fun TestScope.runOn(draft: TaskDraft) = RunOn(server, backgroundScope).also {
        it.update(draft)
        it.resume()
    }

    private fun TestScope.pass(ms: Long) {
        advanceTimeBy(ms)
        runCurrent()
    }

    @Test
    fun `Automatic names no machine, and only an offered one can be picked`() = runTest {
        val runOn = runOn(fix)
        pass(200)
        assertTrue(runOn.active)
        assertEquals(listOf("linux", "mac"), runOn.machines.map { it.instanceId })
        assertNull(server.previews.single().target)
        assertNull(runOn.elsewhere, "placed on the server itself")
        runOn.update(fix.copy(target = mac))
        assertEquals("MacBook", runOn.elsewhere?.name)
        pass(200)
        assertEquals("mac", server.previews.last().target?.instanceId)
        runOn.update(fix.copy(target = mac.copy(instanceId = "box")))
        assertNull(runOn.picked)
    }

    @Test
    fun `a machine without the checkout clones first`() = runTest {
        server.onPreview = { previewOf(extra = ""","withoutCheckout":["mac"]""") }
        val runOn = runOn(fix)
        pass(200)
        assertEquals(listOf(false, true), runOn.machines.map(runOn::needsClone))
    }

    @Test
    fun `what the task needs is read from exactly this text`() = runTest {
        server.onPreview = { previewOf(derive = true) }
        server.onDerive = {
            when {
                "Xcode" in it.prompt -> derivation("""{"status":"derived","requirements":["xcode","sdk:ios"]}""")
                "app" in it.prompt -> derivation("""{"status":"unclear","options":[["xcode"],[]]}""")
                else -> down(it)
            }
        }
        val runOn = runOn(fix)
        assertTrue(runOn.pending, "it isn't known whether it matters")
        pass(200)
        assertTrue(runOn.pending)
        pass(1_000)
        assertFalse(runOn.pending)
        assertEquals(listOf(Capability.xcode, Capability.sdkColonIos), runOn.requirements)
        assertEquals("Fix the Xcode build", server.derives.single().prompt)
        pass(200)
        assertEquals(listOf(Capability.xcode, Capability.sdkColonIos), server.previews.last().requirements, "and asked again with them")
        assertNotNull(runOn.preview)

        runOn.update(fix.copy(prompt = "Fix the app"))
        assertTrue(runOn.pending)
        assertEquals(emptyList(), runOn.requirements, "what an older text needs never stays")
        pass(1_000)
        assertTrue(runOn.unclear)
        runOn.update(fix.copy(prompt = "Fix the app", requirements = emptyList()))
        assertFalse(runOn.unclear || runOn.pending)
        runOn.update(fix.copy(requirements = emptyList()))
        pass(2_000)
        assertEquals(2, server.derives.size, "the operator's answer is never overwritten")

        runOn.update(fix.copy(prompt = "Something else"))
        pass(1_000)
        assertEquals(RequirementsDerivation.Status.failed, runOn.derivation?.status)
        assertEquals(emptyList(), runOn.requirements, "nothing is guessed")
        assertFalse(runOn.pending)
    }

    @Test
    fun `typing is read and asked about once it rests`() = runTest {
        server.onPreview = { previewOf(derive = true) }
        val runOn = runOn(fix)
        pass(200)
        for (length in 1..5) {
            runOn.update(fix.copy(prompt = "Fix the Xcode build" + "!".repeat(length)))
            pass(900)
        }
        assertEquals(0 to 1, server.derives.size to server.previews.size)
        pass(100)
        assertEquals("Fix the Xcode build!!!!!", server.derives.single().prompt)
    }

    @Test
    fun `issue and screenshots are read too, within the server's limits`() = runTest {
        server.onPreview = { previewOf(derive = true) }
        val files =
            listOf("/s/a.PNG", "/s/b.pdf", "/s/c.mov", "/s/d.webp").mapIndexed { i, path ->
                Attachment(id = "$i", name = path, type = null, size = 1, path = path)
            }
        val issue = LinkedIssue(IssueRef(7, "https://x/7", "t".repeat(600), "b".repeat(200_000)), "")
        runOn(fix.copy(prompt = "p".repeat(9_000), issue = issue, attachments = files))
        pass(1_200)
        val read = server.derives.single()
        assertEquals(listOf(8_000, 500, 100_000), listOf(read.prompt.length, read.issue?.title?.length, read.issue?.body?.length))
        assertEquals(listOf("/s/a.PNG", "/s/d.webp"), read.images)
    }

    @Test
    fun `a picked machine or the operator's requirements skip the reading`() = runTest {
        server.onPreview = { previewOf(derive = it.target == null) }
        for (draft in listOf(fix.copy(target = mac), fix.copy(requirements = listOf(Capability.xcode)))) {
            val runOn = runOn(draft)
            assertFalse(runOn.pending)
            pass(5_000)
            assertFalse(runOn.pending)
        }
        assertEquals(emptyList(), server.derives)
        // Back to Automatic it isn't known yet whether reading matters.
        val runOn = runOn(fix.copy(target = mac))
        pass(200)
        runOn.update(fix)
        assertTrue(runOn.pending)
        pass(1_200)
        assertEquals(listOf(Capability.xcode), runOn.requirements)
    }

    @Test
    fun `without the choice nothing is shown, sent or waited for`() = runTest {
        for (answer in listOf(null, PlacementPreview(active = false))) {
            server.onPreview = { answer }
            val runOn = runOn(fix.copy(target = mac, requirements = listOf(Capability.xcode)))
            pass(200)
            assertFalse(runOn.active || runOn.previewFailed || runOn.pending)
            assertNull(runOn.picked)
            assertNull(runOn.elsewhere)
            assertEquals(emptyList(), runOn.requirements)
        }
        assertEquals(emptyList(), server.derives)
    }

    @Test
    fun `a check that failed keeps the operator's choice and has the task read`() = runTest {
        server.onPreview = down
        val picked = runOn(fix.copy(target = mac, requirements = listOf(Capability.xcode)))
        pass(200)
        assertTrue(picked.previewFailed)
        assertEquals(mac to listOf(Capability.xcode), picked.picked to picked.requirements)
        assertEquals("MacBook", picked.elsewhere?.name)
        val automatic = runOn(fix)
        pass(1_200)
        assertEquals(listOf(Capability.xcode), automatic.requirements)
        pass(10_000)
        val asked = server.previews.size
        pass(10_000)
        assertEquals(asked, server.previews.size, "it isn't asked over and over")
        server.onPreview = { previewOf(target = MAC, requirements = """["xcode"]""", derive = true) }
        automatic.resume()
        pass(200)
        assertFalse(automatic.previewFailed)
        assertEquals("MacBook", automatic.elsewhere?.name)
    }

    @Test
    fun `a capability this app doesn't know is not left out quietly`() = runTest {
        server.onPreview = { previewOf(derive = true) }
        for (answer in
            listOf(
                """{"status":"derived","requirements":["xcode","quantum"]}""",
                """{"status":"unclear","options":[["quantum"],[]]}""",
                """{"status":"someday"}""",
            )) {
            server.onDerive = { derivation(answer) }
            val runOn = runOn(fix)
            pass(1_200)
            assertEquals(RequirementsDerivation.Status.failed, runOn.derivation?.status, answer)
            assertEquals(emptyList(), runOn.requirements)
        }
    }

    @Test
    fun `a late answer about something else changes nothing`() = runTest {
        val late = CompletableDeferred<PlacementPreview?>()
        server.onPreview = { if (it.repoPath == "/repos/a") late.await() else null }
        val runOn = runOn(fix)
        pass(200)
        runOn.update(fix.copy(repo = "/repos/b"))
        pass(200)
        late.complete(previewOf(derive = true))
        runCurrent()
        assertFalse(runOn.active)
        assertFalse(runOn.pending)
    }

    @Test
    fun `nothing is asked while the screen is gone`() = runTest {
        val runOn = runOn(fix)
        runOn.pause()
        pass(5_000)
        assertEquals(emptyList(), server.previews)
        runOn.resume()
        pass(200)
        assertEquals(1, server.previews.size)
        runOn.pause()
        runOn.resume()
        pass(200)
        assertEquals(2, server.previews.size, "the machines may be others by now")
    }

    @Test
    fun `the server itself can be picked before it says what it is`() = runTest {
        val self = SessionHost("linux", "My server", InstancePlatform.unknown_default_open_api)
        val runOn = runOn(fix.copy(target = self))
        assertEquals(self, runOn.picked)
        pass(200)
        assertEquals(runOn.machines.first(), runOn.picked, "in the server's words")
        assertNull(runOn.elsewhere)
        server.onPreview = { null }
        runOn.resume()
        pass(200)
        assertNull(runOn.picked, "there is no choice")
    }

    @Test
    fun `the picked server itself isn't elsewhere when its machines can't be read`() = runTest {
        server.onPreview = down
        val runOn = RunOn(server, backgroundScope) { "linux" }
        runOn.update(fix.copy(target = SessionHost("linux", "My server", InstancePlatform.unknown_default_open_api)))
        runOn.resume()
        pass(200)
        assertTrue(runOn.previewFailed)
        assertNull(runOn.elsewhere)
        runOn.update(fix.copy(target = mac))
        assertEquals("MacBook", runOn.elsewhere?.name)
    }
}
