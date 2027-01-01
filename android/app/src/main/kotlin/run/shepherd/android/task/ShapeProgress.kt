package run.shepherd.android.task

import run.shepherd.android.R
import run.shepherd.android.api.models.ShapeMissing
import run.shepherd.android.api.models.ShapeStyle
import run.shepherd.android.api.models.ShapeVerdict
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.machines.Explanation

/**
 * What a round that is under way can honestly say (`ShapeProgress.swift`): how long it has run, and when the
 * server gives up. It reports nothing else before it is done.
 */
object ShapeProgress {
    enum class Wait {
        Reading,
        Long,
        Closing,
    }

    /** As in `src/task-shape.ts`. */
    private const val TIMEOUT = 180L
    private const val TIP_EVERY = 7L
    private val tips =
        listOf(
            words(R.string.shape_tip_questions),
            words(R.string.shape_tip_no_session),
            words(R.string.shape_tip_brief),
            words(R.string.shape_tip_deadline, TIMEOUT / 60),
        )

    fun wait(seconds: Long): Wait =
        when {
            seconds >= 150 -> Wait.Closing
            seconds >= 45 -> Wait.Long
            else -> Wait.Reading
        }

    fun text(wait: Wait): Words =
        words(
            when (wait) {
                Wait.Reading -> R.string.shape_running
                Wait.Long -> R.string.android_shape_wait_long
                Wait.Closing -> R.string.shape_wait_closing
            }
        )

    /** How long it has run, and towards the end how much is left. */
    fun clock(seconds: Long): Words =
        if (wait(seconds) == Wait.Closing) words(R.string.shape_clock_remaining, minutes((TIMEOUT - seconds).coerceAtLeast(0)))
        else Words.Plain(minutes(seconds))

    private fun minutes(seconds: Long) = "${seconds / 60}:${(seconds % 60).toString().padStart(2, '0')}"

    /** They move on by themselves; [paged] is how far the operator went on or back. */
    fun tip(seconds: Long, paged: Int): Words = tips[Math.floorMod(seconds / TIP_EVERY + paged, tips.size)]

    fun engineExplanation(engine: Words) =
        Explanation(
            words(R.string.shape_engine_tip_title),
            words(R.string.shape_engine_tip_summary, engine),
            listOf(
                section(R.string.shape_engine_tip_change_label, R.string.native_compose_shape_engine_change),
                section(R.string.shape_engine_tip_effect_label, R.string.native_compose_shape_engine_effect),
                section(R.string.shape_engine_tip_default_label, R.string.shape_engine_tip_default),
                section(R.string.shape_engine_tip_cost_label, R.string.shape_engine_tip_cost),
            ),
        )

    private fun section(label: Int, text: Int) = Explanation.Section(words(label), words(text))

    // How the prompt reads (`ShapeVerdictCopy`).

    fun style(verdict: ShapeVerdict): Words? =
        when (verdict.style) {
            ShapeStyle.prescribing -> words(R.string.shape_verdict_prescribing)
            ShapeStyle.describing -> words(R.string.shape_verdict_describing)
            ShapeStyle.unknown_default_open_api -> null
        }

    /** What the prompt leaves out. Null when that is only something this app doesn't know. */
    fun missing(verdict: ShapeVerdict): Words? {
        if (verdict.missing.isEmpty()) return words(R.string.shape_verdict_complete)
        val known =
            listOf(
                    ShapeMissing.symptom to R.string.shape_verdict_missing_symptom,
                    ShapeMissing.outcome to R.string.shape_verdict_missing_outcome,
                    ShapeMissing.acceptance to R.string.shape_verdict_missing_acceptance,
                )
                .filter { it.first in verdict.missing }
                .map { words(it.second) }
        return known.ifEmpty { null }?.let { words(R.string.shape_verdict_missing, it.joined(" · ")) }
    }

    val verdictExplanation =
        Explanation(
            words(R.string.shape_verdict_tip_title),
            words(R.string.shape_verdict_tip_summary),
            listOf(
                section(R.string.shape_verdict_prescribing, R.string.shape_verdict_tip_prescribing),
                section(R.string.shape_verdict_describing, R.string.shape_verdict_tip_describing),
                section(R.string.shape_verdict_tip_missing_label, R.string.shape_verdict_tip_missing),
            ),
        )

    val coachExplanation =
        Explanation(
            words(R.string.newtask_coach_tip_title),
            words(R.string.newtask_coach_tip_summary),
            listOf(
                section(R.string.newtask_coach_tip_why_label, R.string.newtask_coach_tip_why),
                section(R.string.newtask_coach_tip_shape_label, R.string.newtask_coach_tip_shape),
                section(R.string.newtask_coach_tip_cost_label, R.string.newtask_coach_tip_cost),
            ),
        )
}
