package run.shepherd.android.actions

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import run.shepherd.android.R
import run.shepherd.android.api.models.ClearMergedPreview
import run.shepherd.android.api.models.ClearMergedResult
import run.shepherd.android.herd.words
import run.shepherd.android.server.Written

/** The cases of `IOSClearMergedCautionTests.swift` that one server without mirrored sessions can have. */
@OptIn(ExperimentalCoroutinesApi::class)
class ClearMergedTest {
    private fun cautions(preview: ClearMergedPreview?, vararg ids: String) =
        ClearMerged.cautions(ids.toList(), preview, "studio")

    @Test
    fun `it warns about the chosen sessions only`() {
        val preview = ClearMergedPreview(listOf("a", "m"), 5, true, mapOf("a" to 2, "m" to 3), localProbesUnavailable = false)
        assertEquals(listOf(words(R.string.clearmerged_leftovers, 2)), cautions(preview, "a"))
        assertEquals(listOf(words(R.string.clearmerged_leftovers, 5)), cautions(preview, "a", "m"))
    }

    @Test
    fun `an unknown count never reads as none`() {
        val blind = ClearMergedPreview(listOf("a"), 0, true, emptyMap(), localProbesUnavailable = true)
        assertEquals(listOf(words(R.string.clearmerged_probes_unavailable)), cautions(blind, "a"))
        val older = ClearMergedPreview(listOf("a"), 0, true)
        assertEquals(listOf(words(R.string.clearmerged_probes_unavailable)), cautions(older, "a"))
        assertEquals(listOf(words(R.string.native_ios_clearmerged_preview_failed, "studio")), cautions(null, "a"))
        assertEquals(emptyList(), cautions(ClearMergedPreview(listOf("a"), 0, false), "a"))
    }

    private class Case(scope: TestScope) {
        val server = FakeActions()
        var live = true
        var refreshes = 0
        val clear = ClearMerged(server, { "studio" }, { live }, { refreshes++ }, scope)
    }

    private fun TestScope.asked(vararg ids: String) =
        Case(this).also {
            it.clear.ask(ids.toList())
            advanceUntilIdle()
        }

    @Test
    fun `it asks before it ends exactly those sessions`() = runTest {
        val case = asked("a", "b")
        assertEquals(emptyList(), case.server.calls)
        assertEquals(words(R.string.clearmerged_desc, 2), case.clear.question?.lines?.first())
        case.clear.cancel()
        case.clear.confirm()
        assertEquals(emptyList(), case.server.calls)
        case.clear.ask(listOf("a", "b"))
        advanceUntilIdle()
        case.server.cleared = Written.Done(ClearMergedResult(listOf("a", "b"), 0))
        case.clear.confirm()
        advanceUntilIdle()
        assertEquals(listOf("clear a,b"), case.server.calls)
        assertNull(case.clear.feedback)
        assertEquals(1, case.refreshes)
    }

    @Test
    fun `sessions that are left and failures are told`() = runTest {
        val answers =
            listOf(
                Written.Done(ClearMergedResult(listOf("a"), 0)) to words(R.string.android_clearmerged_left, 1),
                Written.Refused(null, "no") to words(R.string.android_clearmerged_failed, "no"),
                Written.Offline to words(R.string.android_clearmerged_failed, words(R.string.native_error_offline)),
                Written.Lost to words(R.string.android_plan_unconfirmed),
            )
        for ((answer, text) in answers) {
            val case = asked("a", "b")
            case.server.cleared = answer
            case.clear.confirm()
            advanceUntilIdle()
            assertEquals(text, case.clear.feedback?.text)
        }
    }

    @Test
    fun `while the list isn't live the question stays and nothing is sent`() = runTest {
        val case = asked("a")
        case.live = false
        case.clear.confirm()
        advanceUntilIdle()
        assertEquals(emptyList(), case.server.calls)
        assertEquals(listOf("a"), case.clear.question?.ids)
        case.live = true
        case.clear.confirm()
        advanceUntilIdle()
        assertEquals(listOf("clear a"), case.server.calls)
        assertNull(case.clear.question)
    }

    @Test
    fun `a question whose list is stale or gone doesn't come up`() = runTest {
        val case = Case(this)
        case.live = false
        case.clear.ask(listOf("a"))
        advanceUntilIdle()
        assertNull(case.clear.question)
        case.live = true
        case.clear.ask(listOf("a"))
        case.clear.cancel()
        advanceUntilIdle()
        assertNull(case.clear.question)
    }
}
