package run.shepherd.android.herd

import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.ProviderHandoffStatus.Phase

/**
 * How far a session's move to another CLI is (`ProviderHandoffCopy.swift`). A phase this app doesn't know is a
 * paused handoff that still waits, never a delivered one.
 */
data class HandoffWords(
    val phase: Words,
    val route: Words,
    val notes: List<Words>,
    /** What of the context the new agent has to check. */
    val gaps: List<Words>,
    val tone: Tone,
) {
    enum class Tone { Quiet, Attention, Warning }

    val summary: Words
        get() = listOf(words(R.string.handoff_title), phase).joined(": ")

    companion object {
        fun of(handoff: ProviderHandoffStatus): HandoffWords {
            val phase = handoff.phase
            val held = phase == Phase.failed || phase == Phase.uncertain
            val gaps = handoff.gaps.map(::gap).distinct()
            return HandoffWords(
                phase =
                    words(
                        when (phase) {
                            Phase.preparing -> R.string.handoff_phase_preparing
                            Phase.stopped -> R.string.handoff_phase_stopped
                            Phase.bootstrap -> R.string.handoff_phase_bootstrap
                            Phase.pending -> R.string.handoff_phase_pending
                            Phase.sent -> R.string.handoff_phase_sent
                            Phase.observed -> R.string.handoff_observed
                            Phase.uncertain -> R.string.handoff_phase_uncertain
                            Phase.failed -> R.string.handoff_phase_failed
                            Phase.unknown_default_open_api -> R.string.handoff_paused
                        }
                    ),
                route = words(R.string.handoff_route, name(handoff.sourceProvider), name(handoff.targetProvider)),
                notes =
                    listOfNotNull(
                        when {
                            phase == Phase.failed && handoff.sourceStopped == false -> words(R.string.handoff_source_unchanged)
                            // The server never sends it twice, so the operator checks first.
                            held -> words(R.string.handoff_failed)
                            phase != Phase.observed -> words(R.string.handoff_waiting)
                            else -> null
                        },
                        words(R.string.handoff_summary_waiting).takeIf { handoff.waitingForOperator == true },
                    ),
                gaps = gaps,
                tone =
                    when {
                        held -> Tone.Warning
                        phase == Phase.observed && gaps.isEmpty() -> Tone.Quiet
                        else -> Tone.Attention
                    },
            )
        }

        private fun gap(gap: String): Words =
            words(
                when {
                    gap.startsWith("git") -> R.string.handoff_git_gap
                    gap.startsWith("plan") -> R.string.handoff_plan_gap
                    gap.startsWith("evidence") -> R.string.handoff_storage_gap
                    else -> R.string.handoff_transcript_gap
                }
            )

        private fun name(provider: AgentProvider): Words =
            when (provider) {
                AgentProvider.claude -> Words.Plain("Claude Code")
                AgentProvider.codex -> Words.Plain("Codex")
                AgentProvider.unknown_default_open_api -> words(R.string.android_unknown)
            }
    }
}
