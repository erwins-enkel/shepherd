package run.shepherd.android.task

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import run.shepherd.android.R
import run.shepherd.android.api.models.ShapeMissing
import run.shepherd.android.api.models.ShapeStyle
import run.shepherd.android.api.models.ShapeVerdict
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.task.ShapeProgress.Wait

/** The waiting cases of `ComposeShapeCoreTests.swift` and the verdict of `PromptCoachTests.swift`. */
class ShapeProgressTest {
    @Test
    fun `the wait counts towards the server's deadline`() {
        assertEquals(
            listOf(Wait.Reading, Wait.Reading, Wait.Long, Wait.Long, Wait.Closing, Wait.Closing),
            listOf(0L, 44, 45, 149, 150, 400).map(ShapeProgress::wait),
        )
        assertEquals(Words.Plain("1:05"), ShapeProgress.clock(65))
        assertEquals(words(R.string.shape_clock_remaining, "0:25"), ShapeProgress.clock(155))
        assertEquals(words(R.string.shape_clock_remaining, "0:00"), ShapeProgress.clock(400))
    }

    @Test
    fun `hints move on every seven seconds and page both ways`() {
        val first = ShapeProgress.tip(0, 0)
        assertEquals(words(R.string.shape_tip_questions), first)
        assertEquals(first, ShapeProgress.tip(6, 0))
        assertEquals(words(R.string.shape_tip_no_session), ShapeProgress.tip(7, 0))
        assertEquals(first, ShapeProgress.tip(28, 0))
        val last = words(R.string.shape_tip_deadline, 3)
        for ((seconds, paged) in listOf(0L to -1, 0L to -9, 7L to 2)) assertEquals(last, ShapeProgress.tip(seconds, paged))
    }

    @Test
    fun `a verdict claims nothing this app doesn't know`() {
        val verdict = ShapeVerdict(ShapeStyle.prescribing, listOf(ShapeMissing.acceptance, ShapeMissing.symptom))
        assertEquals(words(R.string.shape_verdict_prescribing), ShapeProgress.style(verdict))
        val both = listOf(words(R.string.shape_verdict_missing_symptom), words(R.string.shape_verdict_missing_acceptance)).joined(" · ")
        assertEquals(words(R.string.shape_verdict_missing, both), ShapeProgress.missing(verdict))
        val odd = ShapeVerdict(ShapeStyle.unknown_default_open_api, listOf(ShapeMissing.unknown_default_open_api))
        assertNull(ShapeProgress.style(odd))
        assertNull(ShapeProgress.missing(odd), "something is missing, so it isn't complete")
        assertEquals(words(R.string.shape_verdict_complete), ShapeProgress.missing(odd.copy(missing = emptyList())))
    }
}
