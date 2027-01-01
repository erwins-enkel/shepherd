package run.shepherd.android.epics

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import run.shepherd.android.R
import run.shepherd.android.api.models.EpicChildElsewhere
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RemoteSettlePending
import run.shepherd.android.api.models.RemoteSettleReason
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.HerdData
import run.shepherd.android.herd.HerdLens
import run.shepherd.android.herd.HerdSource
import run.shepherd.android.herd.NOW
import run.shepherd.android.herd.git
import run.shepherd.android.herd.session
import run.shepherd.android.herd.words
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd
import run.shepherd.android.ui.HerdContent
import run.shepherd.android.ui.HerdControls
import run.shepherd.android.ui.herdUiState

/** The cases about integrated children of `EpicFlowTests.swift` and `IOSEpicGroupingTests.swift`. */
class IntegratedNoteTest {
    private val mac = SessionHost("mac-id", "MacBook", InstancePlatform.macos)
    private val merged = git(PrState.merged).copy(number = 77)
    private val integrated = child(201).copy(integratedPrNumber = 77)

    private fun settle(session: String = "m1", reason: RemoteSettleReason = RemoteSettleReason.busy) =
        RemoteSettlePending(201, 200, mac, session, reason)

    @Test
    fun `only the pull request the epic took in counts`() {
        assertTrue(IntegratedNote.isIntegrated(integrated, merged))
        assertFalse(IntegratedNote.isIntegrated(integrated, git().copy(number = 77)))
        assertFalse(IntegratedNote.isIntegrated(integrated, merged.copy(number = 78)))
        assertFalse(IntegratedNote.isIntegrated(integrated, null))
        assertFalse(IntegratedNote.isIntegrated(child(201), merged))
        assertFalse(IntegratedNote.isIntegrated(null, merged))
    }

    @Test
    fun `every reason names its machine, and an unknown one is on its way`() {
        val local = IntegratedNote(200)
        assertEquals(words(R.string.integrated_chip, 200), local.label)
        assertFalse(local.warns)
        assertEquals(
            listOf(words(R.string.integrated_local_happens), words(R.string.integrated_local_todo)),
            local.explanation.sections.map { it.text },
        )
        val warns =
            setOf(RemoteSettleReason.held, RemoteSettleReason.not_merged_there, RemoteSettleReason.rejected, RemoteSettleReason.unsupported)
        val known = RemoteSettleReason.entries - RemoteSettleReason.unknown_default_open_api
        for (reason in known) assertEquals(reason in warns, IntegratedNote(200, mac, reason).warns, "$reason")
        assertEquals(known.size, known.map { IntegratedNote(200, mac, it).label }.toSet().size)
        val requested = IntegratedNote(200, mac, RemoteSettleReason.requested)
        assertEquals(words(R.string.integrated_chip_remote, 200, "MacBook", words(R.string.integrated_requested_status)), requested.label)
        for (other in listOf(RemoteSettleReason.unknown_default_open_api, null)) {
            assertEquals(requested.label, IntegratedNote(200, mac, other).label)
            assertEquals(requested.explanation, IntegratedNote(200, mac, other).explanation)
        }
    }

    @Test
    fun `an open settle is listed once and completes what the epic says`() {
        val statuses = listOf("/repos/app", "/repos/other").map { drain(repo = it).copy(remoteSettle = listOf(settle())) } + drain()
        val open = PendingSettle.all(statuses).single()
        assertEquals("/repos/app", open.repo)
        assertEquals("mac-id" to "m1", open.key)
        assertEquals(words(R.string.integrated_pending_row_aria, 201, "MacBook"), open.description)
        val grouped = IntegratedNote(300, mac)
        assertEquals(grouped, PendingSettle.note(grouped, null))
        assertEquals(open.note, PendingSettle.note(null, open))
        assertEquals(IntegratedNote(300, mac, RemoteSettleReason.busy), PendingSettle.note(grouped, open))
    }

    @Test
    fun `the list notes integrated work and keeps a row for what it can't show`() {
        val own = session("s1").copy(epicParent = 193, issueNumber = 201)
        val there = session("m1", repo = "/mac/calendar").copy(host = mac)
        val epics = mapOf(calendar to EpicEntry(calendarEpic(integrated)))
        val status = drain().copy(remoteSettle = listOf(settle(), settle("gone", RemoteSettleReason.offline)))
        val herd = HerdData(listOf(own.copy(repoPath = calendar.repo)), git = mapOf("s1" to merged), drain = mapOf(calendar.repo to status))
        val machine = MachineHerd(mac, SessionConnection(SessionConnection.State.connected, NOW), HerdData(listOf(there)))
        val source = HerdSource(UUID(0, 1), "home", "home-id", FeedState(herd, mapOf("mac-id" to machine), loaded = true, live = true), epics)
        val state = herdUiState(listOf(source), HerdControls(), NOW)
        val notes = (state.content as HerdContent.Sections).sections.flatMap { it.rows }.associate { it.key.session to it.note }
        assertEquals(mapOf("s1" to IntegratedNote(193), "m1" to IntegratedNote(200, mac, RemoteSettleReason.busy)), notes)
        assertEquals(listOf("gone"), state.settles.map { it.session })
        assertEquals(emptyList(), herdUiState(listOf(source), HerdControls(lens = HerdLens.Ready), NOW).settles)
        assertEquals(listOf("gone"), herdUiState(listOf(source), HerdControls(repo = "calendar"), NOW).settles.map { it.session })
    }

    @Test
    fun `work an epic sent to a machine is noted there`() {
        val sent = integrated.copy(elsewhere = EpicChildElsewhere(mac, "m1", 77))
        val there = session("m1", repo = "/mac/calendar").copy(host = mac)
        val machine = MachineHerd(mac, SessionConnection(SessionConnection.State.connected, NOW), HerdData(listOf(there), git = mapOf("m1" to merged)))
        fun noteOf(child: run.shepherd.android.api.models.EpicChild): IntegratedNote? {
            val feed = FeedState(HerdData(), mapOf("mac-id" to machine), loaded = true, live = true)
            val source = HerdSource(UUID(0, 1), "home", "home-id", feed, mapOf(calendar to EpicEntry(calendarEpic(child))))
            val content = herdUiState(listOf(source), HerdControls(), NOW).content as HerdContent.Sections
            return content.sections.flatMap { it.rows }.single().note
        }
        assertEquals(IntegratedNote(193, mac), noteOf(sent))
        assertNull(noteOf(sent.copy(elsewhere = EpicChildElsewhere(mac, "other", 77))))
    }

    private fun calendarEpic(child: run.shepherd.android.api.models.EpicChild) = epic(listOf(child), calendar)
}
