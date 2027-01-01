package run.shepherd.android.repo

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoProjectPatch

/** One value for every rule that differs between machines (`RepoRuleMerge.swift`). Machine values never take part. */
data class RepoRuleMerge(
    val project: RepoConfigProject,
    /** The machine whose value counts, by rule. */
    val selections: Map<RepoRule, String> = emptyMap(),
    val leader: String? = null,
) {
    private val baseline = project.rules?.let { jsonFields(it) }.orEmpty().filterKeys { RepoRule.of(it) != null }
    private val values = project.machines.associate { machine -> machine.instanceId to machine.config?.let(::rulesOf) }

    val rules: List<RepoRule> = RepoRule.entries.filter { it.key in baseline }
    val differing: List<RepoRule> =
        rules.filter { rule -> values.values.mapNotNull { it?.get(rule.key) }.distinct().size > 1 }
    val equal: List<RepoRule> = rules - differing.toSet()

    /** Two machines that both took backlog work would do it twice. */
    val needsLeader: Boolean =
        project.machines.any { it.config?.autoDrainEnabled == true || it.config?.criticAllPrs == true }

    val ready: Boolean
        get() =
            baseline.isNotEmpty() &&
                differing.all { rule -> selections[rule]?.let { value(rule, it) } != null } &&
                (!needsLeader || project.machines.any { it.instanceId == leader && it.reachable && it.config != null })

    fun value(rule: RepoRule, machine: String): JsonElement? =
        if (rule.key in baseline) values[machine]?.get(rule.key) else null

    /** All the rules, also those that stay: the first save creates the file. */
    fun patch(): RepoProjectPatch {
        val chosen = differing.mapNotNull { rule -> selections[rule]?.let { value(rule, it) }?.let { rule.key to it } }
        return RepoProjectPatch(rules = fromFields(baseline + chosen), leitrechner = leader?.let(::JsonPrimitive) ?: JsonNull)
    }
}
