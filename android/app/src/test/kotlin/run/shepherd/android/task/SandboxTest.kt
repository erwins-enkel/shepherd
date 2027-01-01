package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.SandboxProfile

/** The sandbox cases of `ComposeParityTests.swift`. */
class SandboxTest {
    private val autonomous = repoConfig(sandbox = "autonomous")

    @Test
    fun `a repo's own profile comes before the server's`() {
        fun inherited(own: String, default: String?) = Sandbox.inherited(repoConfig(sandbox = own, sandboxDefault = default), TaskMode.Code)
        assertEquals(SandboxProfile.trusted, inherited("trusted", "standard"))
        assertEquals(SandboxProfile.standard, inherited("inherit", "standard"))
        assertNull(inherited("inherit", null))
        assertNull(inherited("inherit", "from the future"))
        assertNull(Sandbox.inherited(null, TaskMode.Code))
    }

    @Test
    fun `research and epics can't be autonomous`() {
        for (mode in listOf(TaskMode.Research, TaskMode.Epic)) {
            assertFalse(Sandbox.offers(SandboxProfile.autonomous, mode))
            assertEquals(SandboxProfile.standard, Sandbox.inherited(autonomous, mode))
            assertEquals(SandboxProfile.standard, Sandbox.picked(SandboxProfile.autonomous, mode))
            assertEquals(SandboxProfile.trusted, Sandbox.picked(SandboxProfile.trusted, mode))
        }
        for (mode in listOf(TaskMode.Code, TaskMode.Plain)) {
            assertTrue(Sandbox.offers(SandboxProfile.autonomous, mode))
            assertEquals(SandboxProfile.autonomous, Sandbox.inherited(autonomous, mode))
            assertEquals(SandboxProfile.autonomous, Sandbox.picked(SandboxProfile.autonomous, mode))
        }
    }
}
