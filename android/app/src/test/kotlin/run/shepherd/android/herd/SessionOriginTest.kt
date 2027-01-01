package run.shepherd.android.herd

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.R

/** The origin cases of `IOSSessionListPresentationTests.swift` and `IOSMergedServerPresentationTests.swift`. */
class SessionOriginTest {
    @Test
    fun `a schedule wins over the drain, and an empty one is none`() {
        val manual = session()
        val drained = manual.copy(auto = true)
        assertEquals(SessionOrigin.Manual, SessionOrigin.of(manual))
        assertEquals(SessionOrigin.Drain, SessionOrigin.of(drained))
        assertEquals(SessionOrigin.Drain, SessionOrigin.of(drained.copy(scheduleId = "")))
        assertEquals(SessionOrigin.Scheduled, SessionOrigin.of(drained.copy(scheduleId = "sch-1")))
    }

    @Test
    fun `the filter is offered once there is a choice, or while it is on`() {
        val manual = SessionOrigin.counts(listOf(session("a"), session("b")))
        assertEquals(mapOf(SessionOrigin.Manual to 2), manual)
        assertFalse(SessionOrigin.offered(null, manual))
        assertFalse(SessionOrigin.offered(null, emptyMap()))
        assertTrue(SessionOrigin.offered(SessionOrigin.Drain, manual))
        assertTrue(SessionOrigin.offered(null, SessionOrigin.counts(listOf(session().copy(auto = true)))))
    }

    @Test
    fun `an empty list names the origin`() {
        assertEquals(words(R.string.herd_origin_filter_empty, words(R.string.herd_origin_drain)), SessionOrigin.emptyText(SessionOrigin.Drain, false))
        assertEquals(words(R.string.herd_origin_filters_empty, words(R.string.herd_origin_drain)), SessionOrigin.emptyText(SessionOrigin.Drain, true))
    }
}
