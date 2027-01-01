package run.shepherd.android.queues

import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.UpNextQuickStart
import run.shepherd.android.api.models.UsageLimits
import run.shepherd.android.task.Readiness

/** A start with everything chosen beforehand. */
data class QuickStart(val provider: AgentProvider, val preset: UpNextQuickStart, val state: State) {
    sealed interface State {
        data object Ready : State

        /** The server holds back what it starts, [until] the usage resets; null when that isn't known. */
        data class Held(val until: Long?) : State

        /** The CLI doesn't work. */
        data object Blocked : State

        /** It can't be told whether the CLI works. */
        data object Unread : State
    }

    val enabled: Boolean
        get() = state == State.Ready || state is State.Held

    /** An empty preset means the CLI's own default, which a missing field doesn't. */
    val choice: StartChoice
        get() = StartChoice(provider, preset.model ?: "default", preset.effort ?: "default")
}

/** The operator's quick starts (`up-next-quick-start.ts`). */
object QuickStartRules {
    /** One for each CLI that has one switched on. [current]: whether [launch] is what the server says now. */
    fun quickStarts(launch: Launch, current: Boolean, now: Long): List<QuickStart> {
        val facts = launch.facts ?: return emptyList()
        val presets = facts.settings.upnextQuickStarts ?: return emptyList()
        val ready = StartRules.readyProviders(facts.diagnostics)
        return StartRules.providers.mapNotNull { provider ->
            val preset = (if (provider == AgentProvider.codex) presets.codex else presets.claude)?.takeIf { it.enabled } ?: return@mapNotNull null
            val state =
                when {
                    !current -> QuickStart.State.Unread
                    provider !in ready -> QuickStart.State.Blocked
                    Readiness.holdLikely(facts.settings, launch.limits, provider) ->
                        QuickStart.State.Held(holdReset(launch.limits, Readiness.holdAt(facts.settings), now))
                    else -> QuickStart.State.Ready
                }
            QuickStart(provider, preset, state)
        }
    }

    /** The last reset of the windows that are too full: only then does the hold end. */
    private fun holdReset(limits: UsageLimits?, holdAt: Double, now: Long): Long? =
        listOfNotNull(limits?.session5h, limits?.week).filter { it.pct >= holdAt && it.resetAt > now }.maxOfOrNull { it.resetAt }
}
