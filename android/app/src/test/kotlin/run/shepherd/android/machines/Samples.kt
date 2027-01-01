package run.shepherd.android.machines

import run.shepherd.android.api.models.InstancePlatform
import run.shepherd.android.api.models.Placement
import run.shepherd.android.api.models.PlacementPreview
import run.shepherd.android.api.models.RemoteDispatch
import run.shepherd.android.api.models.RequirementsDerivation
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.client.ShepherdJson

const val MAC = """{"instanceId":"mac","name":"MacBook","platform":"macos"}"""
const val LINUX = """{"instanceId":"linux","name":"moes-tavern","platform":"linux"}"""

val mac = SessionHost("mac", "MacBook", InstancePlatform.macos)
val linux = SessionHost("linux", "moes-tavern", InstancePlatform.linux)

fun placementJson(
    basis: String,
    requirements: String = "[]",
    mode: String = "auto",
    preferred: String = "null",
    target: String = MAC,
    extra: String = "",
) =
    """{"mode":"$mode","target":$target,"requirements":$requirements,"basis":"$basis","preferred":$preferred,
        "by":{"instanceId":"linux","name":"moes-tavern"},"decidedAt":1$extra}"""

fun placement(basis: String, requirements: String = "[]", mode: String = "auto", preferred: String = "null", extra: String = "") =
    ShepherdJson.decodeFromString<Placement>(placementJson(basis, requirements, mode, preferred, extra = extra))

/** What the server answers while it can choose between itself and the Mac. */
fun previewOf(
    target: String = LINUX,
    requirements: String = "[]",
    basis: String = "preference",
    derive: Boolean = false,
    extra: String = "",
): PlacementPreview =
    ShepherdJson.decodeFromString(
        """{"active":true,"placement":${placementJson(basis, requirements, target = target)},"deriveRequirements":$derive,
            "machines":[$LINUX,$MAC]$extra}"""
    )

fun refusedPreview(refusal: String): PlacementPreview =
    ShepherdJson.decodeFromString("""{"active":true,"deriveRequirements":false,"machines":[$LINUX,$MAC],"refusal":$refusal}""")

fun derivation(json: String): RequirementsDerivation = ShepherdJson.decodeFromString(json)

fun dispatchJson(
    id: String = "d1",
    state: String = "waiting",
    readiness: String? = """{"state":"offline","status":"timeout"}""",
    alternatives: String = "[$LINUX]",
    extra: String = "",
) =
    """{"id":"$id","state":"$state","host":$MAC,"summary":"Fix the iOS build","createdAt":1,"updatedAt":2,
        "placement":${placementJson("requirements", """["xcode"]""")},"alternatives":$alternatives
        ${readiness?.let { ""","readiness":$it""" }.orEmpty()}$extra}"""

fun dispatch(
    id: String = "d1",
    state: String = "waiting",
    readiness: String? = """{"state":"offline","status":"timeout"}""",
    alternatives: String = "[$LINUX]",
    extra: String = "",
): RemoteDispatch = ShepherdJson.decodeFromString(dispatchJson(id, state, readiness, alternatives, extra))
