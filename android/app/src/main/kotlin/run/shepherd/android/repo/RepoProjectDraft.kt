package run.shepherd.android.repo

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import run.shepherd.android.api.models.RepoProjectPatch
import run.shepherd.android.api.models.RepoRules

/** Changed rules that stay here until one save commits them all (`RepoProjectDraft.swift`). */
data class RepoProjectDraft(
    /** As the server sent them. */
    val saved: Map<String, JsonElement>,
    private val edits: Map<String, JsonElement> = emptyMap(),
) {
    constructor(rules: RepoRules) : this(jsonFields(rules))

    data class Change(val rule: RepoRule, val before: JsonElement?, val after: JsonElement)

    operator fun get(rule: RepoRule): JsonElement? = edits[rule.key] ?: saved[rule.key]

    fun on(rule: RepoRule): Boolean = (get(rule) as? JsonPrimitive)?.booleanOrNull == true

    fun text(rule: RepoRule): String? = (get(rule) as? JsonPrimitive)?.contentOrNull

    /** Null when the saved value stands. */
    fun changeOf(rule: RepoRule): Change? =
        edits[rule.key]?.takeIf { it != saved[rule.key] }?.let { Change(rule, saved[rule.key], it) }

    val changes: List<Change>
        get() = RepoRule.entries.mapNotNull(::changeOf)

    /** [value] for [rule], and what has to follow from it. */
    fun edited(rule: RepoRule, value: JsonElement): RepoProjectDraft {
        val next = copy(edits = edits + (rule.key to value))
        if (value != JsonPrimitive(true)) return next
        return when (rule) {
            RepoRule.AutoMerge -> next.copy(edits = next.edits + (RepoRule.Draft.key to JsonPrimitive(false)))
            RepoRule.Draft -> {
                val moved = next.edits + (RepoRule.AutoMerge.key to JsonPrimitive(false))
                // The server refuses a draft that only a replaced Critic could sign off.
                val waitsForever = next.criticReplaced && next.text(RepoRule.Signoff) == "critic"
                next.copy(edits = if (waitsForever) moved + (RepoRule.Signoff.key to JsonPrimitive("human")) else moved)
            }
            else -> next
        }
    }

    val criticReplaced: Boolean
        get() = on(RepoRule.Critic) && on(RepoRule.ClaudeReview)

    /** The same changes over newly read [rules]. One that is in effect by now is none any more. */
    fun rebasedOn(rules: RepoRules): RepoProjectDraft {
        val fresh = jsonFields(rules)
        return RepoProjectDraft(fresh, changes.associate { it.rule.key to it.after }.filter { (key, value) -> fresh[key] != value })
    }

    fun patch() = RepoProjectPatch(rules = fromFields(changes.associate { it.rule.key to it.after }))
}
