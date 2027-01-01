package run.shepherd.android.repo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.R
import run.shepherd.android.api.models.PendingRepoConfig
import run.shepherd.android.api.models.RepoConfigMachine
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoConfigProjectWrite
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.api.models.RepoProjectPatch
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.RepoServer

/**
 * One project on all its machines. Changed rules stay in [draft] until one commit saves them; what a machine
 * keeps for itself is saved at once (`IOSRepoSettingsModel.swift`).
 */
class RepoProject(
    val slug: String,
    private val server: RepoServer,
    scope: CoroutineScope,
    private val now: () -> Long,
) : RepoState<RepoConfigProject>(scope) {
    /** Null without any rules to change. Outlives the screen. */
    var draft by mutableStateOf<RepoProjectDraft?>(null)
        private set

    /** The differences being resolved. */
    var merge by mutableStateOf<RepoRuleMerge?>(null)
        private set

    /** The machine picked as the new lead machine. */
    var nextLeader by mutableStateOf<String?>(null)
        private set

    /** What the last commit did. */
    var receipt by mutableStateOf<RepoConfigProjectWrite?>(null)
        private set

    private var pickedMachine by mutableStateOf<String?>(null)

    /** Since when this app has seen a machine offline. */
    var offlineSince by mutableStateOf(mapOf<String, Long>())
        private set

    /** The one that commits. Any machine with a checkout can. */
    val writer: RepoConfigMachine?
        get() {
            val able = value?.machines.orEmpty().filter { it.reachable && it.config != null }
            return able.firstOrNull { it.instanceId == value?.referenceInstanceId } ?: able.firstOrNull()
        }

    /** The one whose own values are shown. */
    val machine: RepoConfigMachine?
        get() {
            val machines = value?.machines.orEmpty()
            return machines.firstOrNull { it.instanceId == (pickedMachine ?: value?.referenceInstanceId) } ?: machines.firstOrNull()
        }

    val localOnly: Boolean
        get() = value?.let(::localOnly) == true

    val hasDifferences: Boolean
        get() =
            value?.differences?.let { it.applicable && (it.fields.isNotEmpty() || it.multipleAutoDrain.isNotEmpty()) } == true

    /** The writer needn't be the machine whose rules are shown, and only it may know of the pull request. */
    val pending: PendingRepoConfig?
        get() = value?.pendingRepoConfig ?: writer?.config?.pendingRepoConfig

    val rulesEditable: Boolean
        get() = editable && writer != null && draft != null

    override suspend fun fetch() = server.project(slug)

    override fun adopted(value: RepoConfigProject) {
        offlineSince =
            value.machines.filter { !it.reachable }.associate { it.instanceId to (offlineSince[it.instanceId] ?: now()) }
        draft = value.rules?.let { rules -> draft?.rebasedOn(rules) ?: RepoProjectDraft(rules) } ?: draft
        merge = merge?.copy(project = value)
    }

    fun edit(rule: RepoRule, value: JsonElement) {
        if (rulesEditable) draft = draft?.edited(rule, value)
    }

    fun discard() {
        if (busy) return
        draft = value?.rules?.let(::RepoProjectDraft)
        dismissSaveProblem()
    }

    fun pickMachine(id: String) {
        pickedMachine = id
    }

    fun beginMerge() {
        if (!rulesEditable) return
        dismissSaveProblem()
        merge = value?.let { RepoRuleMerge(it) }
    }

    fun select(rule: RepoRule, machine: String) {
        if (!busy) merge = merge?.let { it.copy(selections = it.selections + (rule to machine)) }
    }

    fun selectLeader(machine: String) {
        if (!busy) merge = merge?.copy(leader = machine)
    }

    fun endMerge() {
        if (!busy) merge = null
    }

    fun beginLeader() {
        if (!rulesEditable) return
        dismissSaveProblem()
        nextLeader = value?.leitrechner?.instanceId.orEmpty()
    }

    fun pickLeader(machine: String) {
        if (!busy && nextLeader != null) nextLeader = machine
    }

    fun endLeader() {
        if (!busy) nextLeader = null
    }

    val leaderReady: Boolean
        get() =
            nextLeader != value?.leitrechner?.instanceId &&
                value?.machines.orEmpty().any { it.instanceId == nextLeader && it.reachable && it.config != null }

    fun saveRules() {
        draft?.takeIf { it.changes.isNotEmpty() }?.let { commit(it.patch()) }
    }

    fun saveMerge() {
        merge?.takeIf { it.ready }?.let { commit(it.patch()) }
    }

    fun saveLeader() {
        if (leaderReady) commit(RepoProjectPatch(leitrechner = JsonPrimitive(nextLeader)))
    }

    fun dismissReceipt() {
        receipt = null
    }

    private fun commit(patch: RepoProjectPatch) {
        val writer = writer?.instanceId?.takeIf { editable } ?: return
        receipt = null
        // A save that went through is over, also when what follows can't be read.
        save({ server.saveProject(slug, writer, patch) }, reread = true) { written ->
            receipt = written
            // A new lead machine has nothing to do with changed rules.
            if (patch.rules != null) draft = RepoProjectDraft(written.rules)
            merge = null
            nextLeader = null
        }
    }

    fun saveMachine(patch: RepoMachinePatch) {
        val machine = machine?.takeIf { it.reachable && it.config != null } ?: return
        save({ server.saveMachine(slug, machine.instanceId, patch) }) { config ->
            value?.let { project ->
                adopt(
                    project.copy(
                        machines = project.machines.map { if (it.instanceId == machine.instanceId) it.copy(config = config) else it }
                    )
                )
            }
        }
    }

    companion object {
        fun localOnly(project: RepoConfigProject): Boolean {
            val configs = project.machines.mapNotNull { it.config }
            return configs.isNotEmpty() && configs.all { it.localOnly }
        }

        /** Whether the machines share their rules, in one line. */
        fun status(project: RepoConfigProject): Words {
            if (localOnly(project)) return words(R.string.native_repo_local_only)
            if (project.repoConfigCommit != null) return words(R.string.native_repo_rules_shared)
            val differences = project.differences.fields.flatMap { it.fields.keys }.distinct().size
            return if (differences > 0) words(R.string.native_repo_differences, differences) else words(R.string.native_repo_not_shared)
        }
    }
}
