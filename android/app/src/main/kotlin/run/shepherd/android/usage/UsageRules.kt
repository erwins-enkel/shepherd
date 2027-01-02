package run.shepherd.android.usage

import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import run.shepherd.android.R
import run.shepherd.android.api.models.CodexUsageProviderSnapshot
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Tint

/** One usage window of one agent. */
data class UsageWindow(
    val agent: Agent,
    val span: Span,
    /** How much is used, 0 to 100. Null is unknown, which is not the same as nothing used. */
    val pct: Double?,
    /** When it starts over, in milliseconds. Null is unknown. */
    val resetAt: Long?,
    /** The server itself calls its estimate or reading old. */
    val stale: Boolean,
) {
    enum class Agent(val label: Int) {
        Claude(R.string.native_compose_engine_claude),
        Codex(R.string.android_usage_codex),
    }

    enum class Span(val label: Int, /** For where every letter counts. */ val short: Int) {
        FiveHours(R.string.usage_limits_window_5h, R.string.newtask_provider_capacity_window_5h),
        Week(R.string.usage_limits_window_week, R.string.newtask_provider_capacity_window_week),
    }

    /** It started over since, so [pct] is about the window before. */
    fun isOver(now: Long): Boolean = pct != null && resetAt != null && resetAt <= now
}

/** What the usage windows say (`UsageMeter.swift`, `usage-gauges.ts`). */
object UsageRules {
    /** Every window there should be, also those without a value. */
    fun windows(limits: UsageLimits): List<UsageWindow> = claude(limits) + codex(limits)

    private fun claude(limits: UsageLimits): List<UsageWindow> {
        if (limits.subscriptionOnly) return emptyList()
        // What Claude itself said counts as a whole. The rest is the server's estimate, and only that can be `stale`.
        val observed = limits.observed
        fun window(span: UsageWindow.Span, pct: Double?, resetAt: Long?) =
            UsageWindow(UsageWindow.Agent.Claude, span, pct, resetAt.known(), stale = observed == null && limits.stale)
        if (observed != null)
            return listOfNotNull(
                // This plan has no such window.
                if (observed.session5hAbsent == true) null
                else window(UsageWindow.Span.FiveHours, observed.session5h?.pct, observed.session5h?.resetAt),
                window(UsageWindow.Span.Week, observed.week?.pct, observed.week?.resetAt),
            )
        return listOf(
            window(UsageWindow.Span.FiveHours, limits.session5h?.pct, limits.session5h?.resetAt),
            window(UsageWindow.Span.Week, limits.week?.pct, limits.week?.resetAt),
        )
    }

    /** Empty when the server doesn't watch Codex. */
    private fun codex(limits: UsageLimits): List<UsageWindow> {
        val told = limits.providers.orEmpty().firstOrNull { ((it as? JsonObject)?.get("provider") as? JsonPrimitive)?.contentOrNull == "codex" }
        if (told == null) return emptyList()
        val usage =
            try {
                ShepherdJson.decodeFromJsonElement<CodexUsageProviderSnapshot>(told)
            } catch (_: SerializationException) {
                // It is there, but not readable: both windows are unknown.
                null
            }
        fun window(span: UsageWindow.Span, pct: Double?, resetAt: Long?) =
            UsageWindow(UsageWindow.Agent.Codex, span, pct, resetAt.known(), usage?.stale == true)
        return listOf(
            window(UsageWindow.Span.FiveHours, usage?.session5h?.pct, usage?.session5h?.resetAt),
            window(UsageWindow.Span.Week, usage?.week?.pct, usage?.week?.resetAt),
        )
    }

    private fun Long?.known() = this?.takeIf { it > 0 }

    /** Exactly 90 and exactly 50 stay in the lower tier. */
    fun tint(pct: Double): Tint =
        when {
            pct > RED -> Tint.Red
            pct > AMBER -> Tint.Amber
            else -> Tint.Muted
        }

    /** The one the operator runs into first. What may be out of date says nothing about now. */
    fun nearest(windows: List<UsageWindow>, now: Long): UsageWindow? =
        windows.filter { it.pct != null && !it.stale && !it.isOver(now) }.maxByOrNull { it.pct ?: 0.0 }

    fun fill(pct: Double): Float = (pct.coerceIn(0.0, 100.0) / 100).toFloat()

    /** Those the list should warn about. What may be out of date warns about nothing. */
    fun hot(windows: List<UsageWindow>, now: Long): List<UsageWindow> =
        windows.filter { it.pct != null && it.pct > AMBER && !it.stale && !it.isOver(now) }

    const val RED = 90
    const val AMBER = 50
}
