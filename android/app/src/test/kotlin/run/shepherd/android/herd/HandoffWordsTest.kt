package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.ProviderHandoffStatus
import run.shepherd.android.api.models.ProviderHandoffStatus.Phase
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.HandoffWords.Tone

/** The cases of `ProviderHandoffCopyTests.swift`. */
class HandoffWordsTest {
    private fun handoff(phase: Phase, gaps: List<String> = emptyList(), stopped: Boolean? = null, waiting: Boolean? = null) =
        HandoffWords.of(
            ProviderHandoffStatus("h1", phase, AgentProvider.claude, AgentProvider.codex, gaps, 0, stopped, waiting)
        )

    @Test
    fun `phase, route and what waits`() {
        val pending = handoff(Phase.pending)
        assertEquals(listOf(words(R.string.handoff_title), words(R.string.handoff_phase_pending)).joined(": "), pending.summary)
        assertEquals(words(R.string.handoff_route, "Claude Code", "Codex"), pending.route)
        assertEquals(listOf(words(R.string.handoff_waiting)), pending.notes)
        assertEquals(Tone.Attention, pending.tone)
        val observed = handoff(Phase.observed, waiting = true)
        assertEquals(words(R.string.handoff_observed), observed.phase)
        assertEquals(listOf(words(R.string.handoff_summary_waiting)), observed.notes)
        assertEquals(Tone.Quiet, observed.tone)
    }

    @Test
    fun `an uncertain or failed delivery warns that it isn't repeated`() {
        for (phase in listOf(Phase.uncertain, Phase.failed)) {
            assertEquals(Tone.Warning, handoff(phase).tone)
            assertEquals(listOf(words(R.string.handoff_failed)), handoff(phase).notes)
        }
        assertEquals(listOf(words(R.string.handoff_source_unchanged)), handoff(Phase.failed, stopped = false).notes)
    }

    @Test
    fun `each kind of gap is explained once`() {
        val gaps = listOf("git:dirty", "git:unknown", "plan:changed", "evidence:omitted", "transcript:truncated", "other")
        val words = handoff(Phase.observed, gaps)
        assertEquals(Tone.Attention, words.tone)
        assertEquals(
            listOf(R.string.handoff_git_gap, R.string.handoff_plan_gap, R.string.handoff_storage_gap, R.string.handoff_transcript_gap)
                .map { words(it) },
            words.gaps,
        )
    }

    @Test
    fun `an unknown phase is paused and still waits`() {
        val json = """{"id":"h2","phase":"rerouting","sourceProvider":"codex","targetProvider":"claude","gaps":[],"omitted":0}"""
        val words = HandoffWords.of(ShepherdJson.decodeFromString<ProviderHandoffStatus>(json))
        assertEquals(words(R.string.handoff_paused), words.phase)
        assertEquals(listOf(words(R.string.handoff_waiting)), words.notes)
        assertEquals(Tone.Attention, words.tone)
        assertTrue(words.gaps.isEmpty())
    }
}
