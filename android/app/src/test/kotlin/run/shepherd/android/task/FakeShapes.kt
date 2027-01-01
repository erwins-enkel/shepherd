package run.shepherd.android.task

import run.shepherd.android.api.models.ShapeBriefRequest
import run.shepherd.android.api.models.ShapeRequest
import run.shepherd.android.api.models.ShapeRound
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.server.ShapeServer

const val QUESTIONS =
    """{"id":"single","prompt":"Scope?","kind":"single","options":["A","B"]},
       {"id":"multi","prompt":"Checks?","kind":"multi","options":["X","Y"]},
       {"id":"text","prompt":"Detail?","kind":"freeform"}"""

fun shapeRoundJson(problem: String = "Problem", questions: String = QUESTIONS) =
    """{"draft":{"problem":"$problem","outcome":"Outcome","constraints":["Keep API"],"nonGoals":["Rewrite"]},
        "block":{"type":"question-form","id":"shape-questions","questions":[$questions]}}"""

fun shapeRound(problem: String = "Problem", questions: String = QUESTIONS): ShapeRound =
    ShepherdJson.decodeFromString(shapeRoundJson(problem, questions))

class FakeShapes : ShapeServer {
    var onShape: suspend (ShapeRequest) -> ShapeRound = { shapeRound() }
    var onBrief: suspend (ShapeBriefRequest) -> String = { "Brief" }
    var onHint: suspend (String) -> Boolean = { false }
    val requests = mutableListOf<ShapeRequest>()
    val briefs = mutableListOf<ShapeBriefRequest>()

    override suspend fun shape(request: ShapeRequest) = onShape(request.also { requests += it })

    override suspend fun brief(request: ShapeBriefRequest) = onBrief(request.also { briefs += it })

    override suspend fun prescribes(prompt: String) = onHint(prompt)
}
