package run.shepherd.android.epics

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.EpicChildState
import run.shepherd.android.api.models.EpicTiming
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

/** The cases of `EpicFlowTests.swift`, `EpicChainTests.swift` and `EpicFoldTests.swift`. */
class EpicFlowTest {
    private fun numbers(flow: EpicFlow) = flow.stages.map { stage -> stage.children.map { it.number } }

    private fun merged(vararg numbers: Long) = numbers.associateWith { EpicChildState.merged }

    @Test
    fun `stages follow the longest way through the blockers`() {
        val flow = EpicFlow(content111().children)
        assertEquals("[[101], [102, 103], [104, 105, 106, 108, 109, 110], [107]]", numbers(flow).toString())
        assertEquals(4, flow.stage(107))
        assertNull(flow.stage(999))
        assertEquals(listOf(106L), flow.blockers[107])
    }

    @Test
    fun `the current stage skips what is merged`() {
        assertEquals(1, EpicFlow(content111().children).currentStage)
        assertEquals(3, EpicFlow(content111(merged(101, 102, 103)).children).currentStage)
        assertNull(EpicFlow(content111(allMerged()).children).currentStage)
        assertTrue(EpicFlow(emptyList()).stages.isEmpty())
    }

    @Test
    fun `itself, issues outside the epic and doubles don't count as blockers`() {
        val flow = EpicFlow(listOf(child(1, listOf(1, 99)), child(2, listOf(1, 1))))
        assertEquals(listOf(listOf(1L), listOf(2L)), numbers(flow))
        assertEquals(mapOf(1L to emptyList(), 2L to listOf(1L)), flow.blockers)
    }

    @Test
    fun `a circle drops the edge that closes it`() {
        assertEquals(listOf(listOf(2L), listOf(1L)), numbers(EpicFlow(listOf(child(1, listOf(2)), child(2, listOf(1))))))
    }

    @Test
    fun `within a stage children stand below what they wait for`() {
        val flow = EpicFlow(listOf(child(1), child(2), child(3, listOf(2)), child(4, listOf(1))))
        assertEquals(listOf(listOf(1L, 2L), listOf(4L, 3L)), numbers(flow))
    }

    private fun chain(number: Long, states: Map<Long, EpicChildState> = emptyMap()) =
        assertNotNull(EpicDigest(content111(states)).chain(number))

    @Test
    fun `a chain names what it needs and what it makes possible`() {
        assertEquals(EpicChain(101, 1, 4, emptyList(), listOf(102, 103), 2, false), chain(101))
        val fanOut = chain(103, merged(101) + (103L to EpicChildState.running))
        assertEquals(listOf(EpicChain.Need(101, true)), fanOut.needs)
        assertEquals(listOf<Long>(104, 105, 106, 108, 109, 110) to 6, fanOut.unlocks to fanOut.parallel)
        val early = chain(102, mapOf(102L to EpicChildState.running))
        assertEquals(listOf(EpicChain.Need(101, false)), early.needs)
        assertEquals(emptyList<Long>() to 0, early.unlocks to early.parallel)
        val last = chain(107, allMerged() + (107L to EpicChildState.running))
        assertTrue(last.isLast && last.unlocks.isEmpty())
        assertNull(EpicDigest(content111()).chain(999))
    }

    @Test
    fun `a chain reads as one sentence`() {
        val needs = listOf(EpicChain.Need(101, true), EpicChain.Need(102, false), EpicChain.Need(104, false))
        val open = { number: Int -> words(R.string.native_ios_epic_need_open, "#$number") }
        val chain = EpicChain(103, 2, 3, needs.take(2), emptyList(), 0, false)
        assertEquals(listOf(Words.Plain("✓ #101"), open(102)).joined(" · "), EpicText.needs(chain, 2))
        assertEquals(
            listOf(listOf(Words.Plain("✓ #101"), open(102)).joined(" · "), Words.Plain("+1")).joined(" "),
            EpicText.needs(chain.copy(needs = needs), 2),
        )
        assertEquals(
            words(
                R.string.native_ios_epic_chain_aria,
                words(R.string.native_ios_epic_needs_none),
                1,
                4,
                101,
                listOf(Words.Plain("#102, #103"), words(R.string.native_ios_epic_parallel, 2)).joined(", "),
            ),
            EpicText.chain(chain(101)),
        )
    }

    @Test
    fun `the meter follows the epic's order`() {
        val states = merged(101) + mapOf(102L to EpicChildState.inMinusReview, 103L to EpicChildState.ready)
        assertEquals(listOf(MeterTone.Merged, MeterTone.InFlight) + List(8) { MeterTone.Rest }, EpicDigest(content111(states)).meter)
    }

    @Test
    fun `the clock leaves out breaks and stands still during one`() {
        val running = EpicTiming(1_000, null, 200, null, null, 0, 0)
        assertEquals(3_800, EpicText.runMs(running, 5_000))
        assertEquals(2_000, EpicText.runMs(running.copy(pausedAt = 3_000, pausedMs = 0), 9_000))
        assertEquals(0, EpicText.runMs(running.copy(startedAt = null), 9_000))
        val epic = content111().copy(timing = running.copy(startedAt = 0, pausedMs = 0))
        assertEquals(words(R.string.native_ios_epic_since, "2h 47m"), EpicText.clock(epic, 10_020_000))
        assertNull(EpicText.clock(content111(), 0))
    }

    @Test
    fun `titles drop what is said elsewhere`() {
        assertEquals("Content-Plan-Kalender", EpicText.title("Epic: Content-Plan-Kalender"))
        assertEquals("Spuren", EpicText.title("EPIC:   Spuren"))
        assertEquals("Epic:", EpicText.title("Epic:"))
        assertEquals("Epics in iOS", EpicText.title("Epics in iOS"))
        assertEquals("Sortierung", EpicText.step("Stack-Angleichung (#158): Sortierung", 158))
        assertEquals("Stack (#1580): Sortierung", EpicText.step("Stack (#1580): Sortierung", 158))
        assertEquals("Einplanen: je Konto", EpicText.step("Einplanen: je Konto", 111))
    }

    @Test
    fun `lists of numbers show two and then a count`() {
        assertEquals(
            listOf("", "#102", "#102 · #103", "#104 · #105 +2"),
            listOf(emptyList(), listOf(102L), listOf(102L, 103L), listOf(104L, 105L, 106L, 108L)).map { EpicText.numbers(it) },
        )
    }

    private fun fold(states: Map<Long, EpicChildState> = emptyMap(), vararg shown: Long) =
        EpicDigest(content111(states)).fold(shown.toSet())

    @Test
    fun `what has no row is folded by stage`() {
        val fold = fold(emptyMap(), 101)
        assertEquals(9, fold.count)
        assertEquals(listOf(2, 3, 4), fold.stages.map { it.index })
        assertEquals(listOf(listOf(101L), listOf(103L), listOf(106L)), fold.stages.map { it.after })
        assertEquals(listOf(0, 6), fold.stages.first().items.map { it.unlocks })
        assertEquals(EpicFold.Summary.Waiting(listOf(101)), fold.summary)
    }

    @Test
    fun `the summary names what is ready before what is waited for`() {
        val ready = fold(merged(101) + mapOf(102L to EpicChildState.ready, 103L to EpicChildState.running), 103)
        assertEquals(EpicFold.Summary.Ready(1), ready.summary)
        val nothingOpen = fold(merged(101, 103))
        assertEquals(listOf(102L), nothingOpen.stages.first().items.map { it.child.number })
        assertNull(nothingOpen.summary)
        assertEquals(EpicFold(emptyList(), null), fold(allMerged()))
    }

    @Test
    fun `a row belongs to the child that names its session, then to that of its issue`() {
        val digest = EpicDigest(content111(sessions = mapOf(101L to "s-101")))
        assertEquals(101, digest.child("s-101", null)?.number)
        assertEquals(101, digest.child("s-101", 103)?.number)
        assertEquals(103, digest.child("other", 103)?.number)
        assertNull(digest.child("other", null))
        assertEquals(listOf(10, 0, 1), listOf(digest.total, digest.merged, digest.inFlight))
        assertFalse(digest.epic.children.first().isReady)
    }
}
