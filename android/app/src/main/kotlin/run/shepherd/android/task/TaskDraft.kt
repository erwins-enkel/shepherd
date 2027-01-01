package run.shepherd.android.task

import android.content.SharedPreferences
import androidx.core.content.edit
import java.io.File
import java.util.UUID
import kotlinx.serialization.Serializable
import kotlinx.serialization.SerializationException
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.Issue
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.api.models.SandboxProfile
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.TaskTarget
import run.shepherd.android.client.ShepherdJson

/** An attached issue. [prompt] is what the task says when the operator writes nothing. */
@Serializable
data class LinkedIssue(val ref: IssueRef, val prompt: String) {
    constructor(issue: Issue, prompt: String) :
        this(IssueRef(number = issue.number, url = issue.url, title = issue.title, body = issue.body), prompt)
}

/** A start without a clear answer. Sending exactly this again can't start a second task. */
@Serializable
data class Attempt(
    val key: String,
    val spawnId: String,
    val request: CreateSessionRequest,
    /** The machine it went to, if that wasn't the server itself. */
    val machine: String? = null,
)

/**
 * What the operator wrote before each brief, the original first, and the latest brief last. The prompt is the one
 * that is [shown], so that one's text here may be out of date. [accepted] is the latest brief before any edit.
 */
@Serializable
data class PromptVersions(val texts: List<String>, val shown: Int, val accepted: String) {
    fun updated(prompt: String): List<String> = texts.mapIndexed { i, text -> if (i == shown) prompt else text }

    companion object {
        /** Adds [brief] to what there was while [prompt] was written. Only an untouched brief gives way to it. */
        fun accepting(brief: String, before: PromptVersions?, prompt: String): PromptVersions {
            val all = before?.updated(prompt) ?: listOf(prompt)
            val own = if (before != null && all.last() == before.accepted) all.dropLast(1) else all
            return PromptVersions(own + brief, shown = own.size, accepted = brief)
        }
    }
}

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
    /** Null follows the prompt. */
    val mode: TaskMode? = null,
    /** Null is Automatic: the server chooses. */
    val target: SessionHost? = null,
    /** Null leaves it to the server to read them from the task. */
    val requirements: List<Capability>? = null,
    val versions: PromptVersions? = null,
    val sandboxProfile: SandboxProfile? = null,
    val executionEffort: String? = null,
    /** The last command picked, if only one CLI knows it. */
    val command: CommandPin? = null,
) {
    /** Whether there is something to lose. */
    val hasContent: Boolean
        get() = prompt.isNotBlank() || issue != null || attachments.isNotEmpty() || attempt != null || versions != null

    /** Without the issue, and without the prompt if that only came from it. */
    fun unlinked(): TaskDraft = copy(issue = null, prompt = prompt.takeIf { it != issue?.prompt }.orEmpty())

    /**
     * A model belongs to a CLI, so picking one settles that too. Codex runs unconfined, so it never stands in where the
     * operator picked a sandbox.
     */
    val followsProvider: Boolean
        get() = provider == null && model == null && (sandboxProfile == null || sandboxProfile == SandboxProfile.trusted)

    /** The only CLI that knows the command in the prompt. */
    val commandProvider: AgentProvider?
        get() = command?.takeIf { it.token in prompt.split(Regex("""\s+""")) }?.provider

    val taskMode: TaskMode
        get() = mode ?: TaskMode.of(prompt)

    /**
     * Plan gate and autopilot are sent only when picked: the server knows the repo's own setting. Without planned
     * code there is nothing for them to guard. The sandbox follows the same rule, as far as the mode allows it.
     * [machine] is null for Automatic.
     */
    fun request(
        repo: String,
        baseBranch: String,
        run: RunSelection,
        force: Boolean,
        machine: String? = null,
        requirements: List<Capability> = emptyList(),
    ): CreateSessionRequest =
        CreateSessionRequest(
            repoPath = repo,
            baseBranch = baseBranch,
            prompt = prompt.trim().ifEmpty { issue?.prompt.orEmpty() },
            agentProvider = run.provider,
            model = run.model?.takeIf { it != "default" },
            effort = Effort.entries.firstOrNull { it.value == run.effort },
            executionEffort = Effort.entries.firstOrNull { it.value == run.executionEffort },
            sandboxProfile = Sandbox.picked(sandboxProfile, taskMode),
            images = attachments.mapNotNull { it.path }.ifEmpty { null },
            attachmentNames = attachments.filter { it.path != null }.map { it.name }.ifEmpty { null },
            planGateEnabled = if (taskMode.guarded) planGate else false,
            autopilotEnabled = if (taskMode.guarded) autopilot else false,
            research = true.takeIf { taskMode == TaskMode.Research },
            epicAuthoring = true.takeIf { taskMode == TaskMode.Epic },
            plain = true.takeIf { taskMode == TaskMode.Plain },
            target = machine?.let(::TaskTarget),
            requirements = requirements.ifEmpty { null },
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
