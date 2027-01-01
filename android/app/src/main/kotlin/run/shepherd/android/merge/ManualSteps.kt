package run.shepherd.android.merge

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import run.shepherd.android.api.models.PostMergeSteps
import run.shepherd.android.api.models.Session

/** What a person has to do themselves around a merge. */
object ManualSteps {
    /**
     * The texts of the steps that are due before the merge and that nobody acknowledged. Null is a step
     * this version can't read: it is due as well.
     */
    fun due(session: Session): List<String?> =
        if (session.manualStepsAckedAt != null) emptyList()
        else session.manualSteps.filter { primitive(it["postMerge"])?.booleanOrNull != true }.map(::text)

    private fun text(step: Map<String, JsonElement>): String? =
        primitive(step["text"])?.takeIf { it.isString }?.content?.ifBlank { null }

    private fun primitive(value: JsonElement?) = value as? JsonPrimitive

    /** A record whose steps are still owed. */
    fun owed(record: PostMergeSteps?): PostMergeSteps? = record?.takeIf { it.clearedAt == null && it.steps.isNotEmpty() }
}
