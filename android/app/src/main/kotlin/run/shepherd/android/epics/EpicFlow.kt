package run.shepherd.android.epics

import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicChild
import run.shepherd.android.api.models.EpicChildState

val EpicChild.isMerged: Boolean
    get() = state == EpicChildState.merged

val EpicChild.isReady: Boolean
    get() = state == EpicChildState.ready

/** An agent works on it, or its pull request waits for a review. */
val EpicChild.isInFlight: Boolean
    get() = state == EpicChildState.running || state == EpicChildState.inMinusReview

private val inEpicOrder = compareBy<EpicChild>({ it.order }, { it.number })

/** An epic's children by what has to be merged before them (`EpicFlow.swift`, `epic-flow.ts`). */
class EpicFlow(children: List<EpicChild>) {
    data class Stage(/** From 1. */ val index: Int, val children: List<EpicChild>)

    val stages: List<Stage>

    /** What each child waits for inside the epic, merged or not. */
    val blockers: Map<Long, List<Long>>

    init {
        val sorted = children.sortedWith(inEpicOrder)
        val numbers = sorted.mapTo(mutableSetOf()) { it.number }
        blockers = sorted.associate { it.number to it.blockedBy.distinct().filter { b -> b != it.number && b in numbers }.sorted() }
        val stageOf = mutableMapOf<Long, Int>()
        val visiting = mutableSetOf<Long>()
        val kept = mutableListOf<Pair<Long, Long>>()
        // The edge that would close a circle is left out.
        fun visit(number: Long): Int =
            stageOf[number]
                ?: run {
                    visiting += number
                    var stage = 1
                    for (blocker in blockers[number].orEmpty()) {
                        if (blocker in visiting) continue
                        stage = maxOf(stage, visit(blocker) + 1)
                        kept += blocker to number
                    }
                    visiting -= number
                    stage.also { stageOf[number] = it }
                }
        sorted.forEach { visit(it.number) }
        val rowOf = mutableMapOf<Long, Int>()
        stages =
            (1..(stageOf.values.maxOrNull() ?: 0)).map { index ->
                val members =
                    sorted
                        .filter { stageOf[it.number] == index }
                        // Below what they wait for. The sort keeps the epic's order where that says nothing.
                        .sortedBy { child ->
                            val rows = kept.filter { it.second == child.number }.map { rowOf[it.first] ?: 0 }
                            if (rows.isEmpty()) 0.0 else rows.average()
                        }
                members.forEachIndexed { row, child -> rowOf[child.number] = row }
                Stage(index, members)
            }
    }

    fun stage(number: Long): Int? = stages.firstOrNull { stage -> stage.children.any { it.number == number } }?.index

    /** The first stage that isn't merged yet. */
    val currentStage: Int?
        get() = stages.firstOrNull { stage -> stage.children.any { !it.isMerged } }?.index
}

/** One child's place in its epic: what it needs, and what it makes possible (`EpicChain.swift`). */
data class EpicChain(
    val number: Long,
    val stage: Int,
    val stageCount: Int,
    val needs: List<Need>,
    /** What waits for it, in the epic's order, without what is merged. */
    val unlocks: List<Long>,
    /** How many of [unlocks] can start once it is merged, because nothing else holds them. */
    val parallel: Int,
    /** Everything else is merged: the epic lands after it. */
    val isLast: Boolean,
) {
    data class Need(val number: Long, val merged: Boolean)

    companion object {
        /** Null when the epic has no such child. */
        fun of(number: Long, flow: EpicFlow, children: List<EpicChild>): EpicChain? {
            val stage = flow.stage(number) ?: return null
            val merged = children.filter { it.isMerged }.mapTo(mutableSetOf()) { it.number }
            val dependents =
                children.sortedWith(inEpicOrder).filter { it.number != number && !it.isMerged && number in it.blockedBy }
            return EpicChain(
                number = number,
                stage = stage,
                stageCount = flow.stages.size,
                needs = flow.blockers[number].orEmpty().map { Need(it, it in merged) },
                unlocks = dependents.map { it.number },
                parallel = dependents.count { child -> child.blockedBy.all { it == number || it in merged } },
                isLast = children.all { it.number == number || it.isMerged },
            )
        }
    }
}

enum class MeterTone {
    Merged, InFlight, Rest
}

/** An epic and what follows from it. */
data class EpicDigest(val epic: Epic) {
    val flow = EpicFlow(epic.children)

    val total: Int = epic.children.size
    val merged: Int = epic.children.count { it.isMerged }
    val inFlight: Int = epic.children.count { it.isInFlight }

    /** One per child, in the epic's order. */
    val meter: List<MeterTone> =
        epic.children.sortedWith(inEpicOrder).map {
            if (it.isMerged) MeterTone.Merged else if (it.isInFlight) MeterTone.InFlight else MeterTone.Rest
        }

    /** The child a session works on. The issue decides only when no child names the session. */
    fun child(session: String, issue: Long?): EpicChild? =
        epic.children.firstOrNull { it.sessionId == session } ?: epic.children.firstOrNull { it.number == issue }

    fun chain(number: Long): EpicChain? = EpicChain.of(number, flow, epic.children)

    fun fold(shown: Set<Long>) = EpicFold.of(flow, epic.children, shown)
}
