package run.shepherd.android.task

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.Capability
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.PlacementRequest
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.api.models.RequirementsDeriveRequest
import run.shepherd.android.api.models.RequirementsDeriveRequestIssue
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.api.models.TaskTarget
import run.shepherd.android.server.MachineServer
import run.shepherd.android.server.ServerProblemException

/** The task as its requirements are read from it. */
data class TaskText(
    val prompt: String = "",
    val issueTitle: String? = null,
    val issueBody: String? = null,
    /** Where the attached screenshots are on the server. */
    val screenshots: List<String> = emptyList(),
) {
    val hasText: Boolean
        get() = prompt.isNotEmpty() || !issueTitle.isNullOrBlank() || screenshots.isNotEmpty()

    companion object {
        private val screenshot = Regex("""\.(png|jpe?g|gif|webp)$""", RegexOption.IGNORE_CASE)

        fun of(draft: TaskDraft) =
            TaskText(
                draft.prompt.trim(),
                draft.issue?.ref?.title,
                draft.issue?.ref?.body,
                draft.attachments.mapNotNull { it.path }.filter(screenshot::containsMatchIn),
            )
    }
}

/**
 * Where the task will run and what it needs (`RunOnModel.swift`). The server decides; this asks it and shows
 * the answer. Automatic names no machine, so the server chooses again when the task starts. Without a connected
 * machine, or on a server that doesn't know the choice, there is nothing to choose and nothing is sent.
 */
class RunOn(
    private val server: MachineServer,
    private val scope: CoroutineScope,
    /** Which Shepherd the server itself is, for as long as it doesn't list its machines. */
    private val self: () -> String? = { null },
) {
    /** What the operator chose and wrote. */
    private data class Input(
        val repo: String? = null,
        val target: SessionHost? = null,
        /** Null while they are the server's to read. */
        val requirements: List<Capability>? = null,
        val text: TaskText = TaskText(),
    )

    private data class PreviewKey(val repo: String, val requirements: List<Capability>, val target: String?)

    private data class DeriveKey(val repo: String, val text: TaskText)

    /** What the server last said about a repo, whatever the task needs. */
    private data class Known(
        val repo: String,
        val active: Boolean,
        val machines: List<SessionHost> = emptyList(),
        val withoutCheckout: Set<String> = emptySet(),
    )

    private var input by mutableStateOf(Input())
    private var known by mutableStateOf<Known?>(null)
    private var answer by mutableStateOf<Pair<PreviewKey, PlacementPreview>?>(null)
    private var failedFor by mutableStateOf<String?>(null)

    /** Whether the requirements can change where a task of the repo runs, as Automatic last said. */
    private var matters by mutableStateOf<Pair<String, Boolean>?>(null)
    private var derived by mutableStateOf<Pair<DeriveKey, RequirementsDerivation>?>(null)

    private var asking = false
    /** Answered, or failed: asked again only when it changes. */
    private var settled: PreviewKey? = null
    private var previewing: PreviewKey? = null
    private var previewJob: Job? = null
    private var deriving: DeriveKey? = null
    private var deriveJob: Job? = null

    private val here: Known?
        get() = known?.takeIf { it.repo == input.repo }

    /** There are machines to choose from. */
    val active: Boolean
        get() = here?.active == true

    /** The server said there is no choice. */
    private val inactive: Boolean
        get() = here?.active == false && !previewFailed

    /** It isn't known where the task would run. */
    val previewFailed: Boolean
        get() = input.repo != null && failedFor == input.repo

    /** The server itself first, then the connected machines. */
    val machines: List<SessionHost>
        get() = here?.machines.orEmpty()

    /** The operator's machine; null is Automatic. It counts until the server says it can't be chosen. */
    val picked: SessionHost?
        get() = input.target?.let { pick -> here.let { if (it == null) pick else it.machines.firstOrNull { m -> m.instanceId == pick.instanceId } } }

    fun needsClone(machine: SessionHost): Boolean = machine.instanceId in here?.withoutCheckout.orEmpty()

    /** The operator's requirements, or those read from exactly this task. */
    val requirements: List<Capability>
        get() =
            when {
                inactive -> emptyList()
                input.requirements != null -> input.requirements.orEmpty()
                else -> derivation?.takeIf { it.status == RequirementsDerivation.Status.derived }?.requirements.orEmpty().sorted()
            }

    private val previewKey: PreviewKey?
        get() = input.repo?.let { PreviewKey(it, requirements, picked?.instanceId) }

    /** The server's answer for the task as it is now. Null while it is being asked. */
    val preview: PlacementPreview?
        get() = answer?.takeIf { it.first == previewKey }?.second

    /** The machine the task goes to, if it isn't the server itself. */
    val elsewhere: SessionHost?
        get() {
            picked?.let { pick -> return pick.takeIf { it.instanceId != (machines.firstOrNull()?.instanceId ?: self()) } }
            return preview?.placement?.takeIf { active && it.target.instanceId != it.by.instanceId }?.target
        }

    private val reads: Boolean
        get() = picked == null && input.requirements == null && !inactive

    private val derives: Boolean
        get() = reads && matters?.takeIf { it.first == input.repo }?.second == true

    private val deriveKey: DeriveKey?
        get() = input.repo?.let { DeriveKey(it, input.text) }

    /** What was read from the task as it is now. Null while it is being read, and when it isn't the server's to read. */
    val derivation: RequirementsDerivation?
        get() = derived?.takeIf { derives && it.first == deriveKey }?.second

    /** Nothing starts before it is known what the task needs, nor before it is known whether that matters. */
    val pending: Boolean
        get() {
            if (!reads || !input.text.hasText) return false
            return matters?.first != input.repo || (derives && derivation == null)
        }

    /** The operator has to say what the task needs. */
    val unclear: Boolean
        get() = derivation?.status == RequirementsDerivation.Status.unclear

    /** The draft as it is now. */
    fun update(draft: TaskDraft) {
        input = Input(draft.repo, draft.target, draft.requirements?.distinct()?.sorted(), TaskText.of(draft))
        ask()
    }

    /** From now on the server is asked, about what was asked before too. */
    fun resume() {
        asking = true
        settled = null
        if (derivation?.status == RequirementsDerivation.Status.failed) derived = null
        ask()
    }

    fun pause() {
        asking = false
        ask()
    }

    private fun ask() {
        val read = deriveKey?.takeIf { asking && derives && it.text.hasText && derived?.first != it }
        if (read != deriving) {
            deriveJob?.cancel()
            deriving = read
            deriveJob = read?.let { scope.launch { derive(it) } }
        }
        // What is being read decides about the next answer, so that one is asked for only then.
        val early = here != null && deriving != null
        val preview = previewKey?.takeIf { asking && !early && it != settled }
        if (preview != previewing) {
            previewJob?.cancel()
            previewing = preview
            previewJob = preview?.let { scope.launch { preview(it) } }
        }
    }

    private suspend fun preview(key: PreviewKey) {
        delay(PREVIEW_DELAY)
        try {
            val request =
                PlacementRequest(key.repo, requirements = key.requirements.ifEmpty { null }, target = key.target?.let(::TaskTarget))
            val preview = server.preview(request)
            known =
                if (preview?.active != true) Known(key.repo, active = false)
                else Known(key.repo, active = true, preview.machines.orEmpty(), preview.withoutCheckout.orEmpty().toSet())
            answer = preview?.let { key to it }
            failedFor = null
            // With a machine named it always says no.
            if (key.target == null) matters = key.repo to (preview?.deriveRequirements == true)
        } catch (_: ServerProblemException) {
            answer = null
            failedFor = key.repo
            // The read finds out itself whether it matters, so the task doesn't start unread.
            if (key.target == null) matters = key.repo to true
        }
        settled = key
        previewing = null
        ask()
    }

    private suspend fun derive(key: DeriveKey) {
        delay(DERIVE_DELAY)
        val text = key.text
        val request =
            RequirementsDeriveRequest(
                repoPath = key.repo,
                prompt = text.prompt.take(PROMPT_LIMIT),
                issue = text.issueTitle?.let { RequirementsDeriveRequestIssue(it.take(TITLE_LIMIT), text.issueBody?.take(BODY_LIMIT)) },
                images = text.screenshots.ifEmpty { null },
            )
        val read =
            try {
                server.derive(request).takeIf(::understood)
            } catch (_: ServerProblemException) {
                null
            }
        derived = key to (read ?: RequirementsDerivation(RequirementsDerivation.Status.failed))
        deriving = null
        ask()
    }

    /** Without what this app doesn't know the task would seem to need less than it does. */
    private fun understood(read: RequirementsDerivation): Boolean =
        read.status != RequirementsDerivation.Status.unknown_default_open_api &&
            (read.requirements.orEmpty() + read.options.orEmpty().flatten()).none { it == Capability.unknown_default_open_api }

    private companion object {
        val PREVIEW_DELAY = 200.milliseconds
        val DERIVE_DELAY = 1.seconds

        // What the server reads at most.
        const val PROMPT_LIMIT = 8_000
        const val TITLE_LIMIT = 500
        const val BODY_LIMIT = 100_000
    }
}
