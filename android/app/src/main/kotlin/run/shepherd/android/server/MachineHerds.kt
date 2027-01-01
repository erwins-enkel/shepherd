package run.shepherd.android.server

import kotlinx.serialization.json.JsonObject
import run.shepherd.android.api.apis.DefaultApi
import run.shepherd.android.api.models.RemoteSessionsEvent
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionConnection
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.HerdData

/** What a server says about the sessions of a machine connected to it (`RemoteSessions.swift`). */
data class MachineHerd(
    val host: SessionHost,
    /** Whether the server reaches the machine. */
    val connection: SessionConnection,
    /** Only its sessions and the details of [MachinePart]. */
    val herd: HerdData = HerdData(),
    /** What the last attempt couldn't read: [herd] has its last known value there. */
    val unread: Set<MachinePart> = emptySet(),
) {
    /** Only what says so is disconnected; a state this app doesn't know isn't. */
    val disconnected: Boolean
        get() = connection.state == SessionConnection.State.disconnected

    /** These are all the sessions there are. What else is known about them stays. */
    internal fun replacedBy(sessions: List<Session>): MachineHerd {
        val first = sessions.first()
        val git = sessions.mapNotNull { session -> session.git?.let { session.id to it } }.toMap()
        return copy(
            host = checkNotNull(first.host),
            connection = checkNotNull(first.connection),
            herd = herd.copy(sessions = sessions, git = git).pruned(),
        )
    }
}

/** The details a server passes on from a machine. */
enum class MachinePart(internal val read: suspend (DefaultApi, host: String) -> (HerdData) -> HerdData) {
    Git(part({ gitStates(it) }) { copy(git = git + it) }),
    Activity(part({ activityStates(it) }) { copy(activity = it) }),
    WorkingBlocked(part({ getWorkingBlocked(it) }) { copy(workingBlocked = it) }),
    Blocks(part({ getBlocks(it) }) { copy(blocks = it) }),
    AgentAlive(part({ claudeAliveStates(it) }) { copy(agentAlive = it) }),
    Recaps(part({ listRecaps(it) }) { copy(recaps = it) }),
    GhRequests(part({ listGhPermissionRequests(it) }) { copy(ghRequests = it) }),
    RepoRequests(part({ listSharedRepoRequests(it) }) { copy(repoRequests = it) }),
}

private fun <T> part(
    request: suspend DefaultApi.(host: String) -> retrofit2.Response<T>,
    install: HerdData.(T) -> HerdData,
): suspend (DefaultApi, String) -> (HerdData) -> HerdData = { api, host ->
    val value = read { api.request(host) }
    val installed: (HerdData) -> HerdData = { it.install(value) }
    installed
}

/** Everything one server says: about its own sessions, and by instance id about those of its machines. */
internal data class Known(val herd: HerdData = HerdData(), val machines: Map<String, MachineHerd> = emptyMap()) {
    /** [all] sessions as they were just read. */
    fun withSessions(all: List<Session>): Known {
        val (mirrored, own) = all.partition { it.host != null }
        val byMachine = mirrored.filter { it.connection != null }.groupBy { it.host!!.instanceId }
        return Known(herd.copy(sessions = own), byMachine.mapValues { (id, sessions) -> machine(id, sessions) })
    }

    private fun machine(id: String, sessions: List<Session>): MachineHerd {
        val first = sessions.first()
        return (machines[id] ?: MachineHerd(first.host!!, first.connection!!)).replacedBy(sessions)
    }

    /**
     * After one frame, as [HerdData.after]. One about a mirrored session says so by its host.
     *
     * @throws IllegalArgumentException for a frame that isn't what its name says
     */
    fun after(frame: StreamEvent.Frame): Known {
        if (frame.name == REMOTE_SESSIONS) {
            val event = decode<RemoteSessionsEvent>(frame.data)
            val sessions = event.sessions.filter { it.host?.instanceId == event.instanceId && it.connection != null }
            return if (sessions.isEmpty()) copy(machines = machines - event.instanceId)
            else copy(machines = machines + (event.instanceId to machine(event.instanceId, sessions)))
        }
        val host = frame.host.takeIf { frame.name != REMOTE_DISPATCH } ?: return herd.after(frame).let { if (it === herd) this else copy(herd = it) }
        val connection = (frame.data as JsonObject)["connection"]?.let { decode<SessionConnection>(it) }
        val before = machines[host.instanceId] ?: MachineHerd(host, connection ?: return this)
        val after = before.copy(host = host, connection = connection ?: before.connection, herd = before.herd.after(frame))
        // One that isn't listed has nothing to show.
        return if (after.herd.sessions.isEmpty()) copy(machines = machines - host.instanceId)
        else copy(machines = machines + (host.instanceId to after))
    }

    companion object {
        const val REMOTE_SESSIONS = "remote:sessions"
        const val REMOTE_DISPATCH = "remote:dispatch"
    }
}

/** The machine a frame is about, or null when it is about the server itself. */
internal val StreamEvent.Frame.host: SessionHost?
    get() = (data as? JsonObject)?.get("host")?.takeIf { it is JsonObject }?.let { decode<SessionHost>(it) }
