package run.shepherd.android.repo

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.decodeFromJsonElement
import run.shepherd.android.api.models.PendingRepoConfig
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigDifferences
import run.shepherd.android.api.models.RepoConfigLeader
import run.shepherd.android.api.models.RepoConfigMachine
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoConfigProposalChanges
import run.shepherd.android.api.models.RepoRules
import run.shepherd.android.client.ShepherdJson

private val switches =
    listOf(
        "criticEnabled", "criticAllPrs", "criticSmellLensEnabled", "autoAddressEnabled", "autopilotEnabled", "planGateEnabled",
        "autoDrainEnabled", "autoMergeEnabled", "buildQueueEnabled", "draftMode", "manualStepsIssueEnabled",
        "preWarmEpicLandingCi", "epicStacksEnabled", "claudeShipStewardDefer",
    )

private fun element(value: Any?): JsonElement =
    when (value) {
        null -> JsonNull
        is Boolean -> JsonPrimitive(value)
        is Number -> JsonPrimitive(value)
        is List<*> -> JsonArray(value.map(::element))
        is Map<*, *> -> JsonObject(value.entries.associate { (key, each) -> key as String to element(each) })
        else -> JsonPrimitive(value.toString())
    }

private val ruleValues =
    switches.associateWith<String, Any?> { false } +
        mapOf("signoffAuthority" to "either", "autoLabel" to "shepherd", "defaultModel" to INHERIT, "defaultEffort" to INHERIT)

fun rules(vararg values: Pair<String, Any?>): RepoRules = ShepherdJson.decodeFromJsonElement(element(ruleValues + values))

fun config(vararg values: Pair<String, Any?>): RepoConfig =
    ShepherdJson.decodeFromJsonElement(
        element(
            ruleValues +
                listOf(
                        "epicClaimAutoRelease", "mergeWithoutCi", "sharedBrowserEnabled", "claudeAiConnectorsEnabled", "hidden", "pinned",
                    )
                    .associateWith { false } +
                mapOf(
                    "fieldSources" to emptyMap<String, String>(),
                    "repoConfigCommit" to null,
                    "maxAuto" to 1,
                    "usageCeilingPct" to 90,
                    "sandboxProfile" to INHERIT,
                    "egressExtraHosts" to emptyList<String>(),
                    "browserAllowedHosts" to emptyList<String>(),
                    "repoMode" to "github",
                    "previewOpenMode" to "ask",
                ) +
                values
        )
    )

fun machine(id: String, config: RepoConfig?, reachable: Boolean = config != null) =
    RepoConfigMachine(id, id.uppercase(), RepoConfigMachine.Membership.present, reachable, "disconnected".takeIf { !reachable }, config)

fun project(
    vararg machines: RepoConfigMachine,
    rules: RepoRules? = rules(),
    reference: String? = machines.firstOrNull()?.instanceId,
    commit: String? = null,
    leader: RepoConfigLeader? = null,
    pending: PendingRepoConfig? = null,
) =
    RepoConfigProject(
        remoteSlug = "owner/app",
        complete = machines.all { it.reachable },
        referenceInstanceId = reference,
        rules = rules,
        repoConfigCommit = commit,
        leitrechner = leader,
        machines = machines.toList(),
        differences = RepoConfigDifferences(true, true, emptyList(), emptyList(), emptyList()),
        pendingRepoConfig = pending,
    )

val waiting = PendingRepoConfig(7, "https://github.com/owner/app/pull/7", RepoConfigProposalChanges(criticEnabled = true))

inline fun <reified T> body(value: T): String = ShepherdJson.encodeToString(value)
