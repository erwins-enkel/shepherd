package run.shepherd.android.push

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import run.shepherd.android.api.models.PushCategories

class FakePhone : PushPhone {
    override var hasGoogleServices = true
    override var canNotify = true
    override var language = "en"

    /** What Google answers to a registration. Null: nothing. */
    @Volatile var onRegister: ((UUID, String) -> Unit)? = null
    val calls = CopyOnWriteArrayList<String>()
    val shown = CopyOnWriteArrayList<PushNote>()
    val cleared = CopyOnWriteArrayList<String>()

    override fun register(server: UUID, key: String): Boolean {
        calls += "register $key"
        if (key == "broken") return false
        onRegister?.invoke(server, key)
        return true
    }

    override fun unregister(server: UUID) {
        calls += "unregister"
    }

    override fun show(server: UUID, note: PushNote) {
        shown += note
    }

    override fun clear(owner: String, session: String) {
        cleared += "$owner $session"
        shown.removeIf { it.session == session }
    }

    override fun clear(server: UUID) = shown.clear()
}

class MemoryPush : PushStore {
    private val saved = ConcurrentHashMap<UUID, Set<String>>()
    override var asked = false

    override fun endpoints(server: UUID) = saved[server].orEmpty()

    override fun save(server: UUID, endpoints: Set<String>) {
        saved[server] = endpoints
    }

    private val choices = ConcurrentHashMap<UUID, PushCategories>()

    override fun categories(server: UUID) = choices[server]

    override fun save(server: UUID, categories: PushCategories?) {
        if (categories == null) choices.remove(server) else choices[server] = categories
    }

    private val instances = ConcurrentHashMap<UUID, String>()

    override fun direct(): Map<UUID, String> = instances.toMap()

    override fun saveDirect(server: UUID, instance: String?) {
        if (instance == null) instances.remove(server) else instances[server] = instance
    }

    private val relaying = ConcurrentHashMap<UUID, Boolean>()

    override fun relays(server: UUID) = relaying[server] ?: true

    override fun saveRelays(server: UUID, on: Boolean?) {
        if (on == null) relaying.remove(server) else relaying[server] = on
    }

    override var delivered: List<Delivered> = emptyList()

    private val told = ConcurrentHashMap<UUID, PushRelay>()

    override fun told(server: UUID) = told[server]

    override fun saveTold(server: UUID, relay: PushRelay?) {
        if (relay == null) told.remove(server) else told[server] = relay
    }
}
