package run.shepherd.android.usage

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonElement
import run.shepherd.android.api.models.LimitWindow
import run.shepherd.android.api.models.ObservedLimitWindow
import run.shepherd.android.api.models.ObservedLimitWindows
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Tint
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.StreamEvent
import run.shepherd.android.usage.UsageWindow.Agent
import run.shepherd.android.usage.UsageWindow.Span

/** The cases of `UsageMeterTests.swift`, and that what is unknown is never shown as zero. */
@OptIn(ExperimentalCoroutinesApi::class)
class UsageRulesTest {
    private fun limits(
        fiveHours: Double? = null,
        week: Double? = null,
        stale: Boolean = false,
        subscriptionOnly: Boolean = false,
        observed: ObservedLimitWindows? = null,
        providers: List<JsonElement>? = null,
    ) =
        UsageLimits(
            fiveHours?.let { LimitWindow(it, 1_000) },
            week?.let { LimitWindow(it, 2_000) },
            emptyList(),
            null,
            stale,
            null,
            subscriptionOnly,
            observed,
            providers,
        )

    private fun shares(limits: UsageLimits) = UsageRules.windows(limits).map { it.span to it.pct }

    @Test
    fun `the colours change above 50 and above 90`() {
        val tints = listOf(91.0, 90.0, 51.0, 50.0, 0.0).map(UsageRules::tint)
        assertEquals(listOf(Tint.Red, Tint.Amber, Tint.Amber, Tint.Muted, Tint.Muted), tints)
        assertEquals(listOf(0f, 0.42f, 1f), listOf(-10.0, 42.0, 130.0).map(UsageRules::fill))
    }

    @Test
    fun `a window without a value is unknown, not empty`() {
        assertEquals(listOf(Span.FiveHours to 30.0, Span.Week to null), shares(limits(fiveHours = 30.0)))
        assertEquals(listOf(Span.FiveHours to null, Span.Week to null), shares(limits()))
        assertEquals(listOf(Span.FiveHours to 0.0, Span.Week to 70.0), shares(limits(0.0, 70.0)))
        assertEquals(emptyList(), shares(limits(30.0, subscriptionOnly = true)))
        assertTrue(UsageRules.windows(limits(30.0, stale = true)).first().stale)
    }

    @Test
    fun `what Claude said isn't filled up with estimates`() {
        val week = ObservedLimitWindow(12.0, 2_000, 1)
        assertEquals(listOf(Span.FiveHours to null, Span.Week to 12.0), shares(limits(80.0, 90.0, observed = ObservedLimitWindows(null, week))))
        val ultra = ObservedLimitWindows(null, week, session5hAbsent = true)
        assertEquals(listOf(Span.Week to 12.0), shares(limits(80.0, 90.0, observed = ultra)))
    }

    @Test
    fun `an old estimate doesn't make what Claude said old`() {
        val observed = ObservedLimitWindows(ObservedLimitWindow(95.0, 1_000, 1), null)
        val windows = UsageRules.windows(limits(1.0, 1.0, stale = true, observed = observed))
        assertFalse(windows.any { it.stale })
        assertEquals(listOf(95.0), UsageRules.hot(windows, now = 10).map { it.pct })
    }

    @Test
    fun `Codex has windows of its own`() {
        fun codex(json: String) =
            UsageRules.windows(limits(1.0, 1.0, providers = listOf(ShepherdJson.parseToJsonElement(json)))).filter { it.agent == Agent.Codex }
        val told =
            """{"provider":"codex","kind":"tokens","totalTokens":1,"session5hTokens":1,"weekTokens":1,"updatedAt":null,"stale":true,"session5h":null,"week":{"pct":55,"resetAt":0}}"""
        assertEquals(
            listOf(UsageWindow(Agent.Codex, Span.FiveHours, null, null, true), UsageWindow(Agent.Codex, Span.Week, 55.0, null, true)),
            codex(told),
        )
        assertEquals(listOf(null, null), codex("""{"provider":"codex"}""").map { it.pct })
        assertEquals(emptyList(), codex("""{"provider":"claude"}"""))
    }

    @Test
    fun `only a current value above half warns`() {
        val windows = UsageRules.windows(limits(50.0, 62.4))
        assertEquals(listOf(Span.Week), UsageRules.hot(windows, now = 10).map { it.span })
        assertEquals(emptyList(), UsageRules.hot(windows, now = 5_000), "it started over since")
        assertEquals(emptyList(), UsageRules.hot(UsageRules.windows(limits(99.0, 99.0, stale = true)), now = 10))
        assertFalse(windows.first().isOver(10))
        assertTrue(windows.first().isOver(5_000))
    }

    @Test
    fun `usage is read with each connection, then follows the server`() = runTest {
        val live = MutableStateFlow(false)
        val frames = MutableSharedFlow<StreamEvent.Frame>()
        var answer: () -> UsageLimits = { throw ServerProblemException(ServerProblem.Unreachable) }
        val usage = ServerUsage({ answer() }, live, frames, backgroundScope)
        runCurrent()
        assertEquals(UsageState(), usage.state.value)
        live.value = true
        runCurrent()
        assertNull(usage.state.value.limits, "a failed read is unknown")
        assertEquals(ServerProblem.Unreachable, usage.state.value.problem)
        val announced = """{"session5h":{"pct":7,"resetAt":9},"week":null,"perModelWeek":[],"credits":null,"stale":false,"calibratedAt":null,"subscriptionOnly":false}"""
        frames.emit(StreamEvent.Frame("usage:limits", ShepherdJson.parseToJsonElement(announced)))
        runCurrent()
        assertEquals(7.0, usage.state.value.windows.first().pct)
        assertTrue(usage.state.value.current)
        live.value = false
        runCurrent()
        assertFalse(usage.state.value.current)
        live.value = true
        runCurrent()
        assertEquals(7.0, usage.state.value.windows.first().pct, "the last known value stays")
        assertFalse(usage.state.value.current)
        answer = { limits(20.0) }
        live.value = false
        runCurrent()
        live.value = true
        runCurrent()
        assertEquals(20.0, usage.state.value.windows.first().pct)
    }

    @Test
    fun `a slow read doesn't overwrite what was announced meanwhile`() = runTest {
        val frames = MutableSharedFlow<StreamEvent.Frame>()
        val hold = CompletableDeferred<UsageLimits>()
        val usage = ServerUsage({ hold.await() }, MutableStateFlow(true), frames, backgroundScope)
        runCurrent()
        val announced = """{"session5h":{"pct":7,"resetAt":9},"week":null,"perModelWeek":[],"credits":null,"stale":false,"calibratedAt":null,"subscriptionOnly":false}"""
        frames.emit(StreamEvent.Frame("usage:limits", ShepherdJson.parseToJsonElement(announced)))
        hold.complete(limits(99.0))
        runCurrent()
        assertEquals(7.0, usage.state.value.windows.first().pct)
    }

    @Test
    fun `the nearest window is the fullest one that still says something about now`() {
        fun window(pct: Double?, resetAt: Long? = null, stale: Boolean = false) =
            UsageWindow(UsageWindow.Agent.Claude, Span.Week, pct, resetAt, stale)
        val windows = listOf(window(20.0), window(60.0), window(null), window(99.0, resetAt = 5), window(98.0, stale = true))
        assertEquals(60.0, UsageRules.nearest(windows, now = 10)?.pct)
        assertEquals(null, UsageRules.nearest(windows.drop(2), now = 10))
    }
}
