package run.shepherd.android.task

import java.io.File
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

class MemoryDrafts : DraftStore {
    private val drafts = ConcurrentHashMap<UUID, TaskDraft>()

    override fun load(server: UUID) = drafts[server] ?: TaskDraft()

    override fun save(server: UUID, draft: TaskDraft, durable: Boolean) {
        drafts[server] = draft
    }

    override fun files(server: UUID) = File("/nonexistent/$server")

    override fun forget(server: UUID) {
        drafts.remove(server)
    }
}
