package run.shepherd.android.chat

import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class MemoryChats : ChatStore {
    private val chats = ConcurrentHashMap<Pair<UUID, String>, SavedChat>()

    override fun load(server: UUID, session: String) = chats[server to session] ?: SavedChat()

    override fun save(server: UUID, session: String, chat: SavedChat) {
        chats[server to session] = chat
    }

    override fun forget(server: UUID) {
        chats.keys.removeIf { it.first == server }
    }
}
