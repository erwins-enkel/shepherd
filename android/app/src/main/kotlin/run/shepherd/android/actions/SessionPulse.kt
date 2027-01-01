package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.util.Locale
import kotlin.math.roundToLong
import run.shepherd.android.R
import run.shepherd.android.api.models.ChecksState
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.Session
import run.shepherd.android.api.models.SessionActivitySignalCiPolling
import run.shepherd.android.api.models.SessionCiRestartFailedEvent
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.api.models.SteerLogEntry
import run.shepherd.android.api.models.WorkflowJob
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** What is wrong with a session in a way the operator can do something about (`IOSPulseActions.swift`). */
sealed interface Pulse {
    /** A job runs well past its usual time. */
    data class Overdue(val job: WorkflowJob) : Pulse

    /** The agent was asked again and again to fix CI on the same commit. */
    data class Looping(val fixes: Int) : Pulse

    val title: Words
        get() =
            when (this) {
                is Overdue -> words(R.string.pulse_title_ci_overdue)
                is Looping -> words(R.string.pulse_title_looping)
            }

    fun summary(now: Long): Words =
        when (this) {
            is Looping -> words(R.string.pulse_summary_looping, fixes)
            is Overdue ->
                words(
                    R.string.pulse_summary_overdue,
                    shortName(job.name),
                    ((now - (job.startedAt ?: 0)) / 60_000.0).roundToLong().coerceAtLeast(0),
                    usualMinutes(job.typicalMs ?: 0),
                )
        }

    companion object {
        fun of(session: Session, git: GitState?, steers: List<SteerLogEntry>, now: Long): Pulse? {
            if (session.status == SessionStatus.blocked || session.status == SessionStatus.archived) return null
            if (git?.state != PrState.`open`) return null
            val fixes = trailingFixes(steers)
            if (git.checks != ChecksState.success && fixes >= 3) return Looping(fixes)
            if (git.checks != ChecksState.pending) return null
            return overdue(git.jobs.orEmpty(), now)?.let(::Overdue)
        }

        fun overdueAfter(typicalMs: Long): Double = typicalMs + maxOf(typicalMs * 0.5, 180_000.0)

        /** How many of the last steers in a row asked to fix CI on one commit. One that names none counts for any. */
        fun trailingFixes(steers: List<SteerLogEntry>): Int {
            var head: String? = null
            var count = 0
            for (entry in steers.asReversed()) {
                if (entry.kind != "ci_fix") break
                val sha = entry.headSha?.ifEmpty { null }
                if (sha != null && head != null && sha != head) break
                head = head ?: sha
                count++
            }
            return count
        }

        /** The one that is the furthest past its usual time, in proportion to it. */
        private fun overdue(jobs: List<WorkflowJob>, now: Long): WorkflowJob? =
            jobs
                .mapNotNull { job ->
                    val started = job.startedAt ?: return@mapNotNull null
                    val typical = job.typicalMs?.takeIf { it > 0 } ?: return@mapNotNull null
                    val elapsed = now - started
                    (job to elapsed.toDouble() / typical).takeIf { job.state == ChecksState.pending && elapsed > overdueAfter(typical) }
                }
                .maxByOrNull { it.second }
                ?.first

        fun shortName(job: String): String = job.substringAfterLast(" / ")

        fun usualMinutes(ms: Long): String = if (ms < 60_000) "<1" else "~${(ms / 60_000.0).roundToLong()}"

        /** The agent asks for CI itself, which costs tokens. */
        fun polling(signal: SessionActivitySignalCiPolling): Words = words(R.string.pulse_polling_row, signal.polls, tokens(signal.inputTokens))

        fun tokens(n: Long): String {
            if (n < 1_000) return n.toString()
            val (scale, unit) = if (n < 1_000_000) 1_000.0 to "k" else 1_000_000.0 to "M"
            return String.format(Locale.ROOT, if (n / scale < 10) "%.1f" else "%.0f", n / scale) + unit
        }
    }
}

/** That restarting CI failed after the server had taken it on. [count] tells two such events apart. */
data class CiRestartFailure(val reason: SessionCiRestartFailedEvent.Reason, val count: Long)

/** What the operator does about a [Pulse]. Used on the main thread. */
class SessionPulse(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    private val current: () -> PrSituation?,
    /** Also when nobody can tell: switching it off then does no harm. */
    private val autopilot: () -> Boolean,
    private val now: () -> Long,
) {
    private class Restart(val job: String, val at: Long)

    /** The steers the agent got, the oldest first. */
    var steers by mutableStateOf<List<SteerLogEntry>>(emptyList())
        private set

    /** The job the operator is asked about before it is restarted. */
    var asking by mutableStateOf<String?>(null)
        private set

    private var restarting by mutableStateOf<Restart?>(null)
    private var told = current()?.restartFailure

    fun of(at: PrSituation): Pulse? = if (at.reviewing) null else Pulse.of(at.session, at.git, steers, now())

    /** Reads what the agent was asked. What was read last stays if that fails. */
    suspend fun readSteers() {
        try {
            steers = server.steerLog(id)
        } catch (_: ServerProblemException) {
            // Without it a loop goes unnoticed, which the card's own state still shows as red CI.
        }
    }

    /** The situation if something can be sent about a pulse now. */
    private fun ready(): PrSituation? = current()?.takeIf { it.writable && !lane.busy }

    private fun overdue(at: PrSituation): String? = (of(at) as? Pulse.Overdue)?.job?.name

    /** It was asked for a moment ago, and the list still shows the old run. */
    fun isRestarting(job: String): Boolean {
        val restart = restarting ?: return false
        val at = current() ?: return false
        return restart.job == job && overdue(at) == job && now() - restart.at < RESTART_MS
    }

    fun askRestart(job: String) {
        val at = ready() ?: return
        if (overdue(at) == job && !isRestarting(job)) asking = job
    }

    fun cancelRestart() {
        asking = null
    }

    fun confirmRestart() {
        val job = asking ?: return
        asking = null
        val at = ready() ?: return
        if (overdue(at) != job || isRestarting(job)) return
        restarting = Restart(job, now())
        val before = told
        lane.run {
            val result = server.restartCi(id, job)
            // That it failed can be known before the answer is here.
            if (told != before) return@run
            // After a lost answer it may well be under way.
            if (result is Written.Refused || result == Written.Offline) restarting = null
            lane.take(result) {
                    words(if (it.reason == UNSUPPORTED) R.string.pulseactions_rerun_unsupported else R.string.pulseactions_rerun_failed)
                }
                ?.let { lane.done(words(R.string.pulseactions_rerun_started, Pulse.shortName(job))) }
        }
    }

    /** There is, or may be, an autopilot to take over from. */
    val canTakeOver: Boolean
        get() = autopilot()

    /** The operator takes care of it, so the autopilot stops asking. */
    fun takeOver() {
        val at = ready() ?: return
        if (of(at) !is Pulse.Looping || !canTakeOver) return
        lane.run { lane.take(server.autopilot(id, false)) { words(R.string.session_autopilot_toggle_failed) } }
    }

    fun stop() {
        val at = ready() ?: return
        if (of(at) !is Pulse.Looping || at.session.status != SessionStatus.running) return
        lane.run {
            lane.take(server.stop(id)) { words(R.string.pulseactions_stop_failed) }
                ?.let { lane.done(words(R.string.cardmenu_stop_toast, at.session.name)) }
        }
    }

    /** Follows the list and the clock: says what failed meanwhile, and forgets a question or a restart that is over. */
    fun sync() {
        val at = current() ?: return
        val failure = at.restartFailure
        if (failure != null && failure != told) {
            told = failure
            val text =
                when (failure.reason) {
                    SessionCiRestartFailedEvent.Reason.cancel -> R.string.toast_ci_restart_cancel_failed
                    SessionCiRestartFailedEvent.Reason.rerun -> R.string.toast_ci_restart_rerun_failed
                    SessionCiRestartFailedEvent.Reason.unknown_default_open_api -> null
                }
            restarting = null
            asking = null
            lane.fail(if (text == null) words(R.string.pulseactions_rerun_failed) else words(text, at.session.name))
        }
        if (asking != null && overdue(at) != asking) asking = null
        restarting?.let { if (!isRestarting(it.job)) restarting = null }
    }

    fun leave() {
        asking = null
    }

    companion object {
        private const val RESTART_MS = 180_000L

        /** What the server says when the forge can't restart a job. It has no code for it. */
        private const val UNSUPPORTED = "unsupported"

        /** When this changes, the agent may have been asked something new. Null when it won't be. */
        fun steersKey(at: PrSituation): Any? =
            if (at.session.status == SessionStatus.done || at.session.status == SessionStatus.archived) null
            else listOf(at.session.status, at.git?.checks, at.git?.headSha)
    }
}
