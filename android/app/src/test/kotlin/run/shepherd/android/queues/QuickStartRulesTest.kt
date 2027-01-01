package run.shepherd.android.queues

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.AgentProvider.claude
import run.shepherd.android.api.models.AgentProvider.codex
import run.shepherd.android.api.models.UpNextQuickStart
import run.shepherd.android.api.models.UpNextQuickStarts
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.queues.QuickStart.State

/** The cases of `up-next-quick-start.test.ts`. */
class QuickStartRulesTest {
    private val presets = UpNextQuickStarts(UpNextQuickStart(true, "opus", "high"), UpNextQuickStart(true, null, null))

    private fun quickStarts(
        vararg ready: AgentProvider = arrayOf(claude, codex),
        presets: UpNextQuickStarts? = this.presets,
        limits: UsageLimits? = usage(30.0),
        current: Boolean = true,
    ): List<QuickStart> {
        val launch = launch(*ready)
        val facts = launch.facts!!.let { it.copy(settings = it.settings.copy(upnextQuickStarts = presets)) }
        return QuickStartRules.quickStarts(Launch(facts, limits), current, now = 500)
    }

    private fun List<QuickStart>.states() = map { it.provider to it.state }

    @Test
    fun `there is one for each CLI that has it switched on`() {
        val both = quickStarts()
        assertEquals(listOf(claude to State.Ready, codex to State.Ready), both.states())
        assertEquals(StartChoice(claude, "opus", "high"), both.first().choice)
        assertEquals(StartChoice(codex, "default", "default"), both.last().choice, "empty is the CLI's default, not the repository's")
        assertEquals(emptyList(), quickStarts(presets = null))
        assertEquals(listOf(codex), quickStarts(presets = presets.copy(claude = UpNextQuickStart(false, null, null))).map { it.provider })
    }

    @Test
    fun `a CLI that doesn't work stays and can't be used`() {
        val one = quickStarts(claude)
        assertEquals(listOf(claude to State.Ready, codex to State.Blocked), one.states())
        assertFalse(one.last().enabled)
    }

    @Test
    fun `claude is held until the last full window resets`() {
        fun claude(limits: UsageLimits) = quickStarts(limits = limits).first()
        assertEquals(State.Held(1_000), claude(usage(85.0)).state)
        assertEquals(State.Held(2_000), claude(usage(85.0, 90.0)).state)
        assertEquals(State.Held(null), claude(usage(85.0, sessionReset = 400)).state, "a reset that has passed says nothing")
        assertTrue(claude(usage(85.0)).enabled)
        assertEquals(State.Ready, quickStarts(limits = usage(85.0)).last().state)
    }

    @Test
    fun `nothing starts when it isn't known whether the CLI works`() {
        val old = quickStarts(current = false)
        assertEquals(listOf(claude to State.Unread, codex to State.Unread), old.states())
        assertTrue(old.none { it.enabled })
        assertEquals(emptyList(), QuickStartRules.quickStarts(Launch(null, null), current = true, now = 0))
    }
}
