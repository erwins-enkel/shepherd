package run.shepherd.android.plan

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.PlanGate
import run.shepherd.android.herd.PlanGateChip
import run.shepherd.android.server.SendProblem

/** Sends a stalled plan's findings back to the planner as a message (`IOSPlanSteer.swift`). */
class PlanSteer(
    /** Null when it was delivered. */
    private val send: suspend (String) -> SendProblem?,
    private val current: () -> PlanSituation?,
    private val lock: PlanLock,
    private val scope: CoroutineScope,
) {
    /** Null until the operator prepared it. */
    var draft by mutableStateOf<String?>(null)
        private set

    var sending by mutableStateOf(false)
        private set

    var problem by mutableStateOf<SendProblem?>(null)
        private set

    private var preparedFor by mutableStateOf<PlanGate?>(null)
    private var sentFor by mutableStateOf<PlanGate?>(null)

    fun offered(now: PlanSituation): Boolean = PlanGateChip.canResolveStall(now.session, now.gate, now.reviewing)

    /** These findings were sent. Another verdict or plan takes the lock away. */
    fun sent(now: PlanSituation): Boolean = sentFor != null && sentFor == now.gate

    /** The draft is about the findings on the screen. */
    fun isOpen(now: PlanSituation): Boolean = draft != null && preparedFor == now.gate && !sent(now)

    fun prepare(text: String) {
        val now = current() ?: return
        if (!offered(now) || sending || sent(now) || isOpen(now)) return
        preparedFor = now.gate
        draft = text
        problem = null
    }

    fun edit(text: String) {
        if (!sending) draft = text
    }

    fun close() {
        if (!sending) draft = null
    }

    fun canSend(now: PlanSituation): Boolean =
        now.writable &&
            now.steerLock == null &&
            !lock.holds(now) &&
            offered(now) &&
            isOpen(now) &&
            !draft.isNullOrBlank()

    fun send() {
        val now = current() ?: return
        val text = draft ?: return
        if (!canSend(now)) return
        sending = true
        lock.sending = true
        problem = null
        scope.launch {
            problem = send(text)
            sending = false
            lock.sending = false
            if (problem == null) {
                sentFor = now.gate
                draft = null
            }
        }
    }
}
