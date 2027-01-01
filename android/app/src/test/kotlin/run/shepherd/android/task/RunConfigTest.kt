package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex

/** The run configuration cases of `ComposeModelCoreTests.swift` and `run-config.ts`. */
class RunConfigTest {
    private fun selected(defaults: RunDefaults?, picks: RunPicks = RunPicks()) = RunConfig.resolve(defaults, picks)

    @Test
    fun `the repo's own settings come before the global ones`() {
        val inherits = RunConfig.defaults(globalSettings(), repoConfig())
        assertEquals(RunSelection(claude, "opus", "high"), selected(inherits))
        val own = RunConfig.defaults(globalSettings(), repoConfig("codex", "gpt-5.5", "low"))
        assertEquals(RunSelection(codex, "gpt-5.5", "low"), selected(own))
        val global = RunConfig.defaults(globalSettings(provider = "codex"), repoConfig())
        assertEquals(RunSelection(codex, "gpt-6-astra", "high"), selected(global))
    }

    @Test
    fun `a repo's model counts only for the CLI that has it`() {
        val defaults = RunConfig.defaults(globalSettings(), repoConfig(model = "sonnet"))
        assertEquals("sonnet", selected(defaults).model)
        assertEquals("gpt-6-astra", selected(defaults, RunPicks(codex)).model)
        val family = RunConfig.defaults(globalSettings(), repoConfig("codex", "codex-latest-sol"))
        assertEquals("codex-latest-sol", selected(family).model)
        // "auto" leaves it to the CLI, although the global setting names a model.
        assertEquals("default", selected(RunConfig.defaults(globalSettings(), repoConfig(model = "auto"))).model)
    }

    @Test
    fun `the effort after the plan comes from the repo, else from the server`() {
        fun effort(own: String?, global: String?, picks: RunPicks = RunPicks()) =
            selected(RunConfig.defaults(globalSettings(execution = global), repoConfig(execution = own)), picks).executionEffort
        assertEquals("low", effort("low", "high"))
        assertEquals("high", effort("inherit", "high"))
        assertEquals("high", effort(null, "high"))
        assertEquals("default", effort("default", "high"))
        // An older server.
        assertEquals("default", effort(null, null))
        // A pick stays when the defaults come.
        assertEquals("xhigh", effort("low", null, RunPicks(executionEffort = "xhigh")))
        // Claude has no such tier.
        assertEquals("ultra", effort(null, null, RunPicks(codex, "gpt-6-astra", executionEffort = "ultra")))
        assertEquals("default", effort(null, null, RunPicks(claude, executionEffort = "ultra")))
    }

    @Test
    fun `Codex is suggested while Claude would be held back and both are ready`() {
        assertEquals(codex, RunConfig.suggestedProvider(claude, diagnosticsOf(), claudeHeld = true))
        assertEquals(claude, RunConfig.suggestedProvider(claude, diagnosticsOf(), claudeHeld = false))
        assertEquals(codex, RunConfig.suggestedProvider(codex, diagnosticsOf(), claudeHeld = true))
        assertEquals(codex, RunConfig.suggestedProvider(codex, null, claudeHeld = false))
        assertEquals(claude, RunConfig.suggestedProvider(claude, null, claudeHeld = true))
        for (state in listOf(null, "optional", "warning", "error", "from the future")) {
            assertEquals(claude, RunConfig.suggestedProvider(claude, diagnosticsOf(claude = state), claudeHeld = true), state)
            assertEquals(claude, RunConfig.suggestedProvider(claude, diagnosticsOf(codex = state), claudeHeld = true), state)
        }
    }

    @Test
    fun `only claude and codex pin a repo`() {
        assertNull(RunConfig.pinnedProvider("inherit"))
        assertNull(RunConfig.pinnedProvider(null))
        assertEquals(codex, RunConfig.pinnedProvider("codex"))
    }

    @Test
    fun `picks survive other defaults, and what wasn't picked follows them`() {
        val picks = RunPicks(claude, "sonnet", "medium")
        val other = RunConfig.defaults(globalSettings(), repoConfig("codex", effort = "ultra"))
        assertEquals(RunSelection(claude, "sonnet", "medium"), selected(other, picks))
        assertEquals(RunSelection(codex, "gpt-6-astra", "ultra"), selected(other))
        // Another CLI without a model of one's own takes that CLI's default.
        assertEquals("opus", selected(other, RunPicks(claude)).model)
    }

    @Test
    fun `what the CLI doesn't have gives way to its default`() {
        val defaults = RunConfig.defaults(globalSettings(), repoConfig("codex"))
        assertEquals("gpt-6-astra", selected(defaults, RunPicks(model = "opus")).model)
        assertEquals("default", selected(defaults, RunPicks(claude, effort = "ultra")).effort)
        assertEquals("default", selected(defaults, RunPicks(model = "gpt-5.5", effort = "max")).effort)
        assertEquals("max", selected(defaults, RunPicks(model = "gpt-6-luna", effort = "max")).effort)
        assertEquals("ultra", selected(defaults, RunPicks(effort = "ultra")).effort)
    }

    @Test
    fun `Mythos needs an account that has it`() {
        fun model(mythos: Boolean) =
            selected(RunConfig.defaults(globalSettings(claude = "claude-mythos-5-2", mythos = mythos), repoConfig())).model
        assertEquals("default", model(false))
        assertEquals("claude-mythos-5-2", model(true))
        assertFalse(RunConfig.pickerModels(claude, null, false).any { "mythos" in it })
    }

    @Test
    fun `a replaced version is offered only while it is the current one`() {
        assertFalse("claude-fable-5-1" in RunConfig.pickerModels(claude, "opus", true))
        assertTrue("claude-fable-5-1" in RunConfig.pickerModels(claude, "claude-fable-5-1", true))
        assertEquals(RunConfig.codexModels + RunConfig.codexFamilies, RunConfig.pickerModels(codex, null, false))
    }

    @Test
    fun `without defaults nothing is made up`() {
        assertEquals(RunSelection(null, null, null), selected(null))
        assertEquals(RunSelection(codex, null, "low"), selected(null, RunPicks(codex, effort = "low")))
    }

    @Test
    fun `every model says what it is good for`() {
        for (model in RunConfig.claudeModels + RunConfig.codexModels) {
            assertNotNull(modelName(model).tag, model)
            assertTrue(modelName(model).cost.length in 1..4, model)
        }
        for (model in RunConfig.claudeModels - "haiku" + RunConfig.codexFamilies) assertNotNull(modelName(model).label, model)
        assertEquals(ModelName(null), modelName("something-new"))
    }
}
