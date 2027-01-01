package run.shepherd.android.epics

import androidx.annotation.StringRes
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicForecast
import run.shepherd.android.api.models.EpicForecastConfidence
import run.shepherd.android.api.models.EpicRunStatus
import run.shepherd.android.api.models.EpicTiming
import run.shepherd.android.herd.SessionCard
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** How an epic is put into words (`EpicText.swift`, `EpicMeter.swift`, `IOSEpicCopy.swift`). */
object EpicText {
    /** Without the "Epic:" that the badge already says. */
    fun title(title: String): String {
        val trimmed = title.trim()
        if (!trimmed.startsWith("epic:", ignoreCase = true)) return trimmed
        return trimmed.drop(5).trim().ifEmpty { trimmed }
    }

    /** A child's title without a first part that only names its epic, as in "Stack (#158): Sorting". */
    fun step(title: String, parent: Long): String {
        val colon = title.indexOf(": ")
        if (colon < 0) return title
        val named = Regex("#$parent(?!\\d)").containsMatchIn(title.take(colon))
        return if (named) title.drop(colon + 2) else title
    }

    /** At most two, then how many more there are. */
    fun numbers(all: List<Long>): String {
        val shown = all.take(2).joinToString(" · ") { "#$it" }
        return if (all.size > 2) "$shown +${all.size - 2}" else shown
    }

    /** How long it ran, without its breaks. 0 before the first start. */
    fun runMs(timing: EpicTiming, now: Long): Long {
        val started = timing.startedAt ?: return 0
        return ((timing.pausedAt ?: timing.landingStartedAt ?: now) - started - timing.pausedMs).coerceAtLeast(0)
    }

    fun clock(epic: Epic, now: Long): Words? {
        val timing = epic.timing?.takeIf { it.startedAt != null } ?: return null
        return words(R.string.native_ios_epic_since, SessionCard.elapsed(0, runMs(timing, now)))
    }

    /** Null while it is idle. An epic that is [held] leads, but doesn't get on. */
    fun run(epic: Epic, held: Boolean): Words? =
        when (epic.run.status) {
            EpicRunStatus.running -> words(if (held) R.string.native_ios_epic_paused else R.string.epic_role_leading)
            EpicRunStatus.paused -> words(R.string.native_ios_epic_paused)
            else -> null
        }

    fun stage(digest: EpicDigest): Words? =
        digest.flow.currentStage?.let { words(R.string.native_ios_epic_stage, it, digest.flow.stages.size) }

    /** [time] writes when it lands. */
    fun forecast(epic: Epic, time: (Long) -> String): Words? {
        val forecast = epic.forecast ?: return null
        forecast.finishAt?.let { return words(R.string.native_ios_epic_lands, time(it), confidence(forecast)) }
        return forecast.remainingMsFromResume?.let { words(R.string.native_ios_epic_remaining, SessionCard.elapsed(0, it)) }
    }

    private fun confidence(forecast: EpicForecast): Words {
        val word =
            when (forecast.confidence) {
                EpicForecastConfidence.veryMinusLow -> words(R.string.epic_tip_confidence_very_low)
                EpicForecastConfidence.low -> words(R.string.epic_tip_confidence_low)
                EpicForecastConfidence.medium -> words(R.string.epic_tip_confidence_medium)
                EpicForecastConfidence.high -> words(R.string.epic_tip_confidence_high)
                EpicForecastConfidence.unknown_default_open_api -> Words.Plain("?")
            }
        return if (forecast.epicSamples == 0L) words(R.string.epic_tip_confidence_repo_only, word) else word
    }

    @StringRes
    fun state(child: EpicChild): Int =
        when (child.state) {
            EpicChildState.merged -> R.string.epicflow_legend_merged
            EpicChildState.ready -> R.string.epicflow_legend_ready
            EpicChildState.inMinusReview -> R.string.epic_state_in_review
            EpicChildState.running -> R.string.epic_state_running
            EpicChildState.blocked,
            EpicChildState.unknown_default_open_api -> R.string.epicflow_legend_waiting
        }

    /** What [chain] needs. Shown are the first [limit], null for all of them. */
    fun needs(chain: EpicChain, limit: Int? = null): Words {
        if (chain.needs.isEmpty()) return words(R.string.native_ios_epic_needs_none)
        val shown = if (limit == null) chain.needs else chain.needs.take(limit)
        val all =
            shown
                .map { if (it.merged) Words.Plain("✓ #${it.number}") else words(R.string.native_ios_epic_need_open, "#${it.number}") }
                .joined(if (limit == null) ", " else " · ")
        val more = chain.needs.size - shown.size
        return if (more > 0) listOf(all, Words.Plain("+$more")).joined(" ") else all
    }

    /** The whole chain as one sentence, for TalkBack. */
    fun chain(chain: EpicChain): Words {
        val unlocks =
            if (chain.unlocks.isEmpty()) words(R.string.native_ios_epic_unlocks_none)
            else Words.Plain(chain.unlocks.joinToString { "#$it" })
        val parallel = words(R.string.native_ios_epic_parallel, chain.parallel).takeIf { chain.parallel >= 2 }
        return words(
            R.string.native_ios_epic_chain_aria,
            needs(chain),
            chain.stage,
            chain.stageCount,
            chain.number,
            listOfNotNull(unlocks, parallel).joined(", "),
        )
    }

    /** Null for one this app doesn't know. */
    fun cli(provider: AgentProvider): Words? =
        when (provider) {
            AgentProvider.claude -> words(R.string.agent_provider_claude)
            AgentProvider.codex -> words(R.string.agent_provider_codex)
            AgentProvider.unknown_default_open_api -> null
        }
}
