package run.shepherd.android.queues

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import run.shepherd.android.api.models.UpNextItem

/** Issues that start together, by the server they are on. */
typealias Batch = Map<ServerQueues, List<UpNextItem>>

/**
 * Starts issues of one or several servers together: asks what has to be asked once for all of them, and sends
 * each server one request. Every server says itself what became of its issues. Used on the main thread.
 */
class BatchStart {
    class Pending internal constructor(internal val batch: Batch, internal val queue: Boolean, internal val ask: Boolean) {
        val count: Int
            get() = batch.values.sumOf { it.size }
    }

    private var undecided by mutableStateOf<Pending?>(null)

    /** What waits for a yes to starting so many at once. */
    var confirming by mutableStateOf<Pending?>(null)
        private set

    /** What is asked before they start. */
    var question by mutableStateOf<StartQuestion?>(null)
        private set

    /** Whether the answer puts them into the queue instead of starting them. */
    val queueing: Boolean
        get() = undecided?.queue == true

    /** Grows with every start that was sent, so that the screen can show what becomes of it. */
    var sent by mutableIntStateOf(0)
        private set

    /** A start that had nothing to ask was sent without [request]. */
    fun sentAlone() {
        sent++
    }

    /** [ask]: the operator wants to choose, even if nothing had to be asked. */
    fun request(batch: Batch, queue: Boolean = false, ask: Boolean = false) {
        dismiss()
        val pending = Pending(batch.filterValues { it.isNotEmpty() }, queue, ask)
        if (!free(pending.batch)) return
        if (!queue && StartRules.needsConfirmation(pending.count)) confirming = pending else decide(pending)
    }

    /** The yes to [pending]. The dialog that asked may have closed already, and [dismiss]ed it. */
    fun confirm(pending: Pending) {
        dismiss()
        decide(pending)
    }

    fun choose(choice: StartChoice) {
        val pending = undecided ?: return
        dismiss()
        send(pending, pending.batch.keys.associateWith { choice })
    }

    fun dismiss() {
        confirming = null
        undecided = null
        question = null
    }

    private fun decide(pending: Pending) {
        val servers = pending.batch.keys.associateWith { it.launching }
        val plan = if (pending.ask) StartRules.question(servers.values)?.let { StartPlan.Ask(it) } ?: return else StartRules.plan(servers)
        when (plan) {
            is StartPlan.Ask -> {
                undecided = pending
                question = plan.question
            }
            is StartPlan.Go -> send(pending, plan.choices)
        }
    }

    private fun send(pending: Pending, choices: Map<ServerQueues, StartChoice?>) {
        // Something else may have begun while the operator was asked.
        if (!free(pending.batch)) return
        for ((queues, items) in pending.batch) queues.start(items, choices[queues], pending.queue)
        sent++
    }

    companion object {
        /** What is selected on [sources], as far as it is in the picked repository. */
        fun selected(sources: List<QueueSource>): Batch =
            sources.associate { at -> at.queues to at.queues.picked.filter { at.shows(it.repoPath) } }.filterValues { it.isNotEmpty() }

        /** A server that is out of reach says so itself, and doesn't hold up the others. */
        fun free(batch: Batch): Boolean = batch.keys.none { it.next.busy } && batch.keys.any { it.live }

        /** Whether the operator can choose at all. */
        fun asks(batch: Batch): Boolean = StartRules.question(batch.keys.map { it.launching }) != null
    }
}
