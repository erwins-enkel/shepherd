package run.shepherd.android.epics

import run.shepherd.android.api.models.EpicChild

/** The children of an epic that have no row of their own, by stage (`EpicFold.swift`). */
data class EpicFold(val stages: List<Stage>, val summary: Summary?) {
    data class Item(val child: EpicChild, /** How many wait for it. */ val unlocks: Int)

    data class Stage(val index: Int, /** What its children wait for. */ val after: List<Long>, val items: List<Item>)

    /** What the lowest of the stages is at. */
    sealed interface Summary {
        data class Ready(val count: Int) : Summary

        data class Waiting(val on: List<Long>) : Summary
    }

    val count: Int
        get() = stages.sumOf { it.items.size }

    companion object {
        fun of(flow: EpicFlow, children: List<EpicChild>, shown: Set<Long>): EpicFold {
            val open = children.filter { !it.isMerged }
            val stages =
                flow.stages.mapNotNull { stage ->
                    val items =
                        stage.children
                            .filter { !it.isMerged && it.number !in shown }
                            .map { child -> Item(child, open.count { it.number != child.number && child.number in it.blockedBy }) }
                    val after = items.flatMap { flow.blockers[it.child.number].orEmpty() }.distinct().sorted()
                    if (items.isEmpty()) null else Stage(stage.index, after, items)
                }
            val first = stages.firstOrNull() ?: return EpicFold(stages, null)
            val ready = first.items.count { it.child.isReady }
            val waiting = first.after.filter { number -> open.any { it.number == number } }
            val summary =
                if (ready > 0) Summary.Ready(ready) else waiting.takeIf { it.isNotEmpty() }?.let(Summary::Waiting)
            return EpicFold(stages, summary)
        }
    }
}
