package run.shepherd.android.machines

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import run.shepherd.android.api.models.PlacementRefusal

/** Why a machine can't take a task (`MachineRefusal` in `ShepherdClient+Placement.swift`). */
data class MachineRefusal(
    val code: String,
    /** The server's own sentence; after `remote_clone_failed` it is the code of the clone's error. */
    val error: String = "",
    /** The machine's name. */
    val machine: String? = null,
    /** None of the machines has all of [missing]; each of them may be there somewhere. */
    val together: Boolean = false,
    /** Machines that would fit, but have no checkout. */
    val elsewhere: List<String> = emptyList(),
    val missing: List<Missing> = emptyList(),
) {
    /** [reason] is null when the server names only the capability. */
    data class Missing(val capability: String, val reason: String? = null)

    constructor(refusal: PlacementRefusal) :
        this(
            code = refusal.code,
            error = refusal.error,
            machine = refusal.host?.name,
            together = refusal.together == true,
            elsewhere = refusal.elsewhere.orEmpty().map { it.name },
            missing = refusal.missing.orEmpty().mapNotNull(::missing),
        )

    companion object {
        private val codes =
            setOf(
                "no_suitable_machine",
                "missing_capabilities",
                "remote_rejected",
                "remote_target_unknown",
                "remote_target_unavailable",
                "remote_target_unreleased",
                "remote_project_missing",
                "remote_project_unknown",
                "remote_upload_failed",
                "remote_clone_failed",
            )

        /** The refusal in an error's [body], or null when it isn't about a machine. What can't be read is left out. */
        fun of(body: JsonObject): MachineRefusal? {
            val code = body.text("code")?.takeIf { it in codes } ?: return null
            return MachineRefusal(
                code = code,
                error = body.text("error").orEmpty(),
                machine = (body["host"] as? JsonObject)?.text("name"),
                together = (body["together"] as? JsonPrimitive)?.booleanOrNull == true,
                elsewhere = body.list("elsewhere").mapNotNull { (it as? JsonObject)?.text("name") },
                missing = body.list("missing").mapNotNull(::missing),
            )
        }

        private fun missing(item: JsonElement?): Missing? =
            when (item) {
                is JsonPrimitive -> item.contentOrNull?.let { Missing(it) }
                is JsonObject -> item.text("capability")?.let { Missing(it, item.text("reason")) }
                else -> null
            }

        private fun JsonObject.list(name: String): List<JsonElement> = (this[name] as? JsonArray).orEmpty()

        private fun JsonObject.text(name: String): String? = (this[name] as? JsonPrimitive)?.contentOrNull
    }
}
