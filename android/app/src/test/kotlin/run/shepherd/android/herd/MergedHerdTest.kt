package run.shepherd.android.herd

import java.util.UUID
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.MachineHerd

/** Which server shows a session, with the cases of `IOSServerHubTests.swift` about the merged list. */
class MergedHerdTest {
    private val a = UUID(0, 1)
    private val b = UUID(0, 2)
    private val c = UUID(0, 3)

    private fun machine(vararg sessions: Session, id: String = "ib", connected: Boolean = true): MachineHerd {
        val host = SessionHost(id, "machine $id", InstancePlatform.linux)
        val state = if (connected) SessionConnection.State.connected else SessionConnection.State.disconnected
        return MachineHerd(host, SessionConnection(state, 1), HerdData(sessions.map { it.copy(host = host) }))
    }

    private fun source(server: UUID, instance: String?, own: List<Session>?, vararg machines: MachineHerd) =
        HerdSource(
            server,
            "$server",
            instance,
            FeedState(
                HerdData(own.orEmpty()),
                loaded = own != null,
                live = own != null,
                machines = machines.associateBy { it.host.instanceId },
            ),
        )

    private fun shown(vararg sources: HerdSource) =
        MergedHerd(sources.toList(), NOW).let { merged -> sources.flatMap(merged::own) + merged.mirrored() }

    private fun keys(vararg sources: HerdSource) = shown(*sources).map { it.key }

    private val s = session("s")

    @Test
    fun `a session of a connected server shows from there only`() {
        assertEquals(listOf(SessionKey(b, "s")), keys(source(a, "ia", emptyList(), machine(s)), source(b, "ib", listOf(s))))
    }

    @Test
    fun `a server that never had its list hides nothing`() {
        assertEquals(listOf(SessionKey(a, "s")), keys(source(a, "ia", emptyList(), machine(s)), source(b, "ib", null)))
        // Nor does one whose list lacks the session.
        assertEquals(
            listOf(SessionKey(b, "other"), SessionKey(a, "s")),
            keys(source(a, "ia", emptyList(), machine(s)), source(b, "ib", listOf(session("other")))),
        )
    }

    @Test
    fun `until a server says who it is, the session id counts`() {
        assertEquals(listOf(SessionKey(b, "s")), keys(source(a, "ia", emptyList(), machine(s)), source(b, null, listOf(s))))
    }

    @Test
    fun `two servers may have different sessions with one id`() {
        assertEquals(
            listOf(SessionKey(a, "s"), SessionKey(b, "s"), SessionKey(a, "s")).distinct(),
            keys(source(a, "ia", listOf(s)), source(b, "ib", listOf(s))),
        )
        // The copy is one of the second server's, whoever else uses the id.
        assertEquals(
            listOf(SessionKey(c, "s"), SessionKey(a, "s")),
            keys(source(a, "ia", emptyList(), machine(s)), source(c, "ic", listOf(s))),
        )
    }

    @Test
    fun `one Shepherd under two addresses shows once`() {
        assertEquals(listOf(SessionKey(a, "s")), keys(source(a, "i", listOf(s)), source(b, "i", listOf(s))))
    }

    @Test
    fun `of two servers that mirror a machine the one that reaches it shows it`() {
        val away = source(a, "ia", emptyList(), machine(s, connected = false))
        val near = source(c, "ic", emptyList(), machine(s))
        assertEquals(listOf(SessionKey(c, "s")), keys(away, near))
        assertEquals(listOf(SessionKey(a, "s")), keys(away, source(c, "ic", emptyList(), machine(s, connected = false))))
        assertEquals(listOf(SessionKey(a, "s")), keys(source(a, "ia", emptyList(), machine(s)), near))
    }

    @Test
    fun `a machine counts as added directly only when all its sessions are`() {
        val both = machine(s, session("t"))
        val coordinator = source(a, "ia", emptyList(), both)
        assertFalse(MergedHerd(listOf(coordinator, source(b, "ib", listOf(s))), NOW).hides(both))
        assertTrue(MergedHerd(listOf(coordinator, source(b, "ib", listOf(s, session("t")))), NOW).hides(both))
    }

    @Test
    fun `a mirrored session's stage comes from its pull request and its repository from its project`() {
        val far = s.copy(remoteSlug = "me/Thing", repoPath = "/Users/me/checkout")
        val mac = machine(far).let { it.copy(herd = it.herd.copy(git = mapOf("s" to git(checks = ChecksState.pending)))) }
        val listed = shown(source(a, "ia", emptyList(), mac)).single()
        assertEquals(HerdStage.CiRunning, listed.stage)
        assertEquals("Thing", listed.repo)
        assertEquals("checkout", shown(source(a, "ia", emptyList(), machine(far.copy(remoteSlug = null)))).single().repo)
    }

    @Test
    fun `several servers are sorted by creation, one keeps its order`() {
        val old = session("old").copy(createdAt = 1)
        val new = session("new").copy(createdAt = 3)
        val single = shown(source(a, "ia", listOf(new, old)))
        assertEquals(listOf("new", "old"), MergedHerd.inOrder(single).map { it.session.id })
        val mixed = shown(source(a, "ia", listOf(new, old)), source(b, "ib", listOf(session("mid").copy(createdAt = 2), session("tie").copy(createdAt = 3))))
        assertEquals(listOf("old", "mid", "new", "tie"), MergedHerd.inOrder(mixed).map { it.session.id })
    }

    @Test
    fun `a session that two machines of one server have shows once, on the machine a screen opens`() {
        val one = source(a, "ia", emptyList(), machine(s, id = "one"), machine(s, session("t"), id = "two"))
        val rows = shown(one)
        assertEquals(listOf(SessionKey(a, "s"), SessionKey(a, "t")), rows.map { it.key })
        for (row in rows) assertEquals(one.feed.machineOf(row.session.id)?.host, row.machine?.host)
    }
}
