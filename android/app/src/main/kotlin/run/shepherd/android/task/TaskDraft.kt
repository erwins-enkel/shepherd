package run.shepherd.android.task

import android.content.SharedPreferences
import androidx.core.content.edit
import java.io.File
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.client.ShepherdJson

/** An attached issue. [prompt] is what the task says when the operator writes nothing. */
@Serializable
data class LinkedIssue(val ref: IssueRef, val prompt: String) {
    constructor(issue: Issue, prompt: String) :
        this(IssueRef(number = issue.number, url = issue.url, title = issue.title, body = issue.body), prompt)
}

/** A start without a clear answer. Sending exactly this again can't start a second task. */
@Serializable data class Attempt(val key: String, val spawnId: String, val request: CreateSessionRequest)

/** A task that wasn't started yet. What the operator didn't pick is null and follows the repo. */
@Serializable
data class TaskDraft(
    val prompt: String = "",
    val repo: String? = null,
    /** By the operator, so it isn't replaced by the repo used last. */
    val repoPicked: Boolean = false,
    val baseBranch: String? = null,
    val issue: LinkedIssue? = null,
    val provider: AgentProvider? = null,
    val model: String? = null,
    val effort: String? = null,
    val planGate: Boolean? = null,
    val autopilot: Boolean? = null,
    val attachments: List<Attachment> = emptyList(),
    val attempt: Attempt? = null,
) {
    /** Whether there is something to lose. */
    val hasContent: Boolean
        get() = prompt.isNotBlank() || issue != null || attachments.isNotEmpty() || attempt != null

    /** Plan gate and autopilot are sent only when picked: the server knows the repo's own setting. */
    fun request(repo: String, baseBranch: String, run: RunSelection, force: Boolean): CreateSessionRequest =
        CreateSessionRequest(
            repoPath = repo,
            baseBranch = baseBranch,
            prompt = prompt.trim().ifEmpty { issue?.prompt.orEmpty() },
            agentProvider = run.provider,
            model = run.model?.takeIf { it != "default" },
            effort = Effort.entries.firstOrNull { it.value == run.effort },
            images = attachments.mapNotNull { it.path }.ifEmpty { null },
            attachmentNames = attachments.filter { it.path != null }.map { it.name }.ifEmpty { null },
            planGateEnabled = planGate,
            autopilotEnabled = autopilot,
            force = true.takeIf { force },
            issueRef = issue?.ref,
        )
}

interface DraftStore {
    fun load(server: UUID): TaskDraft

    /** [durable]: returns only once it is on the disk. */
    fun save(server: UUID, draft: TaskDraft, durable: Boolean = false)

    /** Where the copies of the attached files are. */
    fun files(server: UUID): File

    /** The draft and its files. */
    fun forget(server: UUID)
}

/** [files] holds one directory per server. */
class SavedDrafts(private val preferences: SharedPreferences, private val files: File) : DraftStore {
    override fun load(server: UUID): TaskDraft {
        val json = preferences.getString(server.toString(), null) ?: return TaskDraft()
        return try {
            ShepherdJson.decodeFromString<TaskDraft>(json)
        } catch (_: SerializationException) {
            // Written by another version of the app.
            TaskDraft()
        }
    }

    override fun save(server: UUID, draft: TaskDraft, durable: Boolean) =
        preferences.edit(commit = durable) { putString(server.toString(), ShepherdJson.encodeToString(draft)) }

    override fun files(server: UUID) = File(files, server.toString())

    override fun forget(server: UUID) {
        preferences.edit { remove(server.toString()) }
        files(server).deleteRecursively()
    }
}
