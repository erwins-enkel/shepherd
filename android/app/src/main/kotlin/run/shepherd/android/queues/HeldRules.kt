package run.shepherd.android.queues

import androidx.annotation.StringRes
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.CreateSessionRequest
import run.shepherd.android.api.models.Effort
import run.shepherd.android.api.models.HeldQueueInput
import run.shepherd.android.api.models.HeldReason
import run.shepherd.android.api.models.IssueRef
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.task.RunConfig

/** What can be changed about a held task. A null [provider] leaves the CLI to the server. */
data class HeldDraft(
    val repo: String,
    val branch: String,
    val provider: AgentProvider?,
    /** `"default"` is the CLI's own. */
    val model: String,
    val effort: String,
    val prompt: String,
) {
    /** Another CLI may not have the model and the effort. */
    fun on(provider: AgentProvider, mythosAvailable: Boolean): HeldDraft {
        if (provider == this.provider) return this
        val model = model.takeIf { RunConfig.available(it, provider, mythosAvailable) } ?: DEFAULT
        return copy(provider = provider, model = model, effort = fitting(provider, model))
    }

    fun with(model: String): HeldDraft = copy(model = model, effort = provider?.let { fitting(it, model) } ?: effort)

    /**
     * What was changed here since [base], on top of what the task is [now]. Repository and branch belong together,
     * and so do CLI, model and effort.
     */
    fun onto(now: HeldDraft, base: HeldDraft): HeldDraft {
        val placed = if (place != base.place) this else now
        val run = if (engine != base.engine) this else now
        return HeldDraft(placed.repo, placed.branch, run.provider, run.model, run.effort, if (prompt != base.prompt) prompt else now.prompt)
    }

    /** Whether the same thing was changed here and elsewhere, to something else. */
    fun collides(now: HeldDraft, base: HeldDraft): Boolean =
        listOf<(HeldDraft) -> Any?>({ it.place }, { it.engine }, { it.prompt }).any { part ->
            part(this) != part(base) && part(now) != part(base) && part(this) != part(now)
        }

    private val place
        get() = repo to branch

    private val engine
        get() = Triple(provider, model, effort)

    private fun fitting(provider: AgentProvider, model: String) = effort.takeIf { it in RunConfig.efforts(provider, model) } ?: DEFAULT

    companion object {
        const val DEFAULT = "default"
    }
}

/** The tasks the server holds back (`HeldQueueState.swift`). */
object HeldRules {
    /** They are about the repository the task has: a commit, pull requests or the work of another session in it. */
    fun repoFixed(input: HeldQueueInput): Boolean =
        input.baseCommit != null || input.continuation != null || !input.mergeTrainPrs.isNullOrEmpty() || input.bootstrap == true

    /** The issue that is no longer linked once the task is in another repository. */
    fun droppedIssue(input: HeldQueueInput, draft: HeldDraft): IssueRef? = input.issueRef?.takeIf { draft.repo != input.repoPath }

    fun draft(input: HeldQueueInput) =
        HeldDraft(
            input.repoPath,
            input.baseBranch,
            input.agentProvider,
            input.model ?: HeldDraft.DEFAULT,
            input.effort?.value ?: HeldDraft.DEFAULT,
            input.prompt,
        )

    fun canSave(draft: HeldDraft): Boolean = draft.repo.isNotBlank() && draft.branch.isNotBlank() && draft.prompt.isNotBlank()

    /**
     * The server takes only the whole task, so all of [input] goes back with it: what this app doesn't show, and
     * what a later contract adds. Only what the server keeps by itself is left out.
     */
    fun editRequest(input: HeldQueueInput, draft: HeldDraft): CreateSessionRequest {
        val all = ShepherdJson.encodeToJsonElement(input).jsonObject - KEPT_BY_SERVER
        return ShepherdJson.decodeFromJsonElement<CreateSessionRequest>(JsonObject(all))
            .copy(
                repoPath = draft.repo,
                baseBranch = draft.branch,
                prompt = draft.prompt,
                agentProvider = draft.provider,
                model = draft.model.takeIf { it != HeldDraft.DEFAULT },
                effort = Effort.entries.firstOrNull { it.value == draft.effort },
                issueRef = input.issueRef.takeIf { droppedIssue(input, draft) == null },
            )
    }

    private val KEPT_BY_SERVER = setOf("auto", "heldClaim", "afterSession", "afterSessionId", "queue", "placement")

    @StringRes
    fun reason(reason: HeldReason?): Int =
        when (reason) {
            HeldReason.usage -> R.string.native_held_reason_usage
            HeldReason.capacity -> R.string.native_held_reason_capacity
            HeldReason.after -> R.string.native_held_reason_after
            HeldReason.memory -> R.string.native_held_reason_memory
            HeldReason.queued -> R.string.native_held_reason_queued
            HeldReason.unknown_default_open_api,
            null -> R.string.native_held_reason_unknown
        }
}
