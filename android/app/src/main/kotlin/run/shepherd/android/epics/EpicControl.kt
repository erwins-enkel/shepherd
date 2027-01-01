package run.shepherd.android.epics

import androidx.annotation.StringRes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.Epic
import run.shepherd.android.api.models.EpicAutoBlockers
import run.shepherd.android.api.models.EpicAutoFixOption
import run.shepherd.android.api.models.EpicAutoFixRequest
import run.shepherd.android.api.models.EpicAutoFixResult
import run.shepherd.android.api.models.EpicRunPatch
import run.shepherd.android.api.models.SessionHost
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** Another epic leads the repository: the operator decides what becomes of it before [patch] starts this one. */
data class Takeover(val leader: Long, val patch: EpicRunPatch)

/** A fix that was applied here. [previous] is what the server needs to take it back, exactly as it sent it. */
data class AppliedFix(val effect: Words, val previous: JsonElement?)

/**
 * What the operator can do with one epic (`IOSEpicControl.swift`).
 *
 * One thing is sent at a time, once, and never without a connection. An epic never takes over from another one
 * unasked, and not at all as long as it can't be read which one leads. Used on the main thread.
 */
class EpicControl(
    val key: EpicKey,
    private val server: EpicServer,
    private val directory: EpicDirectory,
    private val feed: StateFlow<FeedState>,
    /** Reads again what the server holds up. */
    private val reread: () -> Unit,
    private val scope: CoroutineScope,
) {
    private val lane =
        ActionLane(
            { null },
            {
                directory.read(key)
                reread()
            },
            scope,
        )
    private val repoName = HerdPartition.repoName(key.repo)

    val busy: Boolean
        get() = lane.busy

    val feedback: Feedback?
        get() = lane.feedback

    fun clearFeedback() {
        if (!lane.busy) lane.feedback = null
    }

    private val hold: EpicHold?
        get() = EpicHold.of(feed.value.herd.drain?.get(key.repo), key.parent)

    /** Runs [work] only with a connection; [failed] says what it was about. */
    private fun send(@StringRes failed: Int, work: suspend () -> Unit) =
        lane.run { if (feed.value.live) work() else lane.fail(because(failed, words(R.string.native_error_offline))) }

    private fun because(@StringRes failed: Int, reason: Words): Words = listOf(words(failed), reason).joined(": ")

    private fun <T> take(@StringRes failed: Int, result: Written<T>): T? =
        lane.take(result, offline = { because(failed, it) }) { because(failed, Words.Plain(it.reason)) }

    // The run.

    /** Waits for the operator's answer. */
    var takeover by mutableStateOf<Takeover?>(null)
        private set

    fun perform(action: EpicRules.Action) =
        when (action) {
            EpicRules.Action.Pause -> update(EpicRunPatch(status = EpicRunPatch.Status.paused))
            EpicRules.Action.Resume -> start(EpicRunPatch(status = EpicRunPatch.Status.running))
            EpicRules.Action.Approve -> approve()
        }

    fun stop() = update(EpicRunPatch(status = EpicRunPatch.Status.idle))

    /** Changes the epic without starting it. */
    fun update(patch: EpicRunPatch) {
        if (patch == EpicRunPatch()) return
        if (patch.status == EpicRunPatch.Status.running) return start(patch)
        send(R.string.epic_update_failed) { save(server.patch(key, patch, null)) }
    }

    /** [patch] sets it running. */
    private fun start(patch: EpicRunPatch) = send(R.string.epic_update_failed) { start(patch, null, null) }

    fun supersede(how: EpicServer.Supersede) {
        val asked = takeover ?: return
        if (lane.busy) return
        takeover = null
        send(R.string.epic_update_failed) { start(asked.patch, how, asked.leader) }
    }

    fun cancelTakeover() {
        takeover = null
    }

    private class Leader(/** Null when none leads. */ val number: Long?)

    /** Null after saying that it couldn't be read. */
    private suspend fun leader(@StringRes failed: Int): Leader? =
        try {
            Leader(server.drain().firstOrNull { it.repoPath == key.repo }?.runSummary?.leadingEpic)
        } catch (_: ServerProblemException) {
            lane.fail(because(failed, words(R.string.native_ios_epic_load_failed)))
            null
        }

    /** [how] is the operator's answer, and it is about [asked] only. */
    private suspend fun start(patch: EpicRunPatch, how: EpicServer.Supersede?, asked: Long?) {
        val leader = (leader(R.string.epic_update_failed) ?: return).number
        val other = leader?.takeIf { it != key.parent }
        if (other != null && (how == null || other != asked)) {
            takeover = Takeover(other, patch)
            return
        }
        val result = server.patch(key, patch, how.takeIf { other != null })
        if (result is Written.Refused && result.code == EpicServer.CONFLICT) {
            // Another one may have started to lead since it was asked.
            val now = (leader(R.string.epic_update_failed) ?: return).number
            if (now != null && now != key.parent) {
                takeover = Takeover(now, patch)
                return
            }
        }
        save(result)
    }

    private fun save(result: Written<Epic?>) {
        take(R.string.epic_update_failed, result)?.let(directory::install)
        if (result is Written.Done) {
            if (result.value == null) directory.read(key)
            reread()
            // Its CLI may have been what held it.
            readBlockers()
        }
    }

    // Approval.

    /** How many reads of epics there were when the last approval was sent. Only a later one shows what came of it. */
    private var approvedAt by mutableStateOf<Long?>(null)

    private fun settled(entry: EpicEntry?): Boolean = approvedAt.let { it == null || (entry?.read ?: 0) > it }

    /**
     * Whether the next child can be approved. The server keeps one approval per repository and starts one child
     * with it, so a second one could start a second child.
     */
    fun canApprove(entry: EpicEntry?): Boolean =
        settled(entry) && entry?.epic?.let { EpicRules.Action.Approve in EpicRules.actions(it) } == true

    /** The same for the hold, which says itself that it waits for it. */
    fun canApproveHold(entry: EpicEntry?): Boolean = settled(entry)

    private val entry: EpicEntry?
        get() = directory.entries.value[key]

    private fun approve() {
        if (canApprove(entry)) sendApproval()
    }

    private fun sendApproval() =
        send(R.string.epic_approve_failed) {
            val leader = leader(R.string.epic_approve_failed) ?: return@send
            // The approval is the repository's: the epic that leads would use it.
            if (leader.number != key.parent) {
                lane.fail(
                    leader.number?.let { words(R.string.epic_run_winding_leader, it) } ?: words(R.string.epic_run_no_leader)
                )
                directory.read(key)
                reread()
                return@send
            }
            val result = server.approveNext(key)
            if (result is Written.Done || result is Written.Lost) approvedAt = directory.reads
            take(R.string.epic_approve_failed, result)?.let(directory::install)
            if (result is Written.Done) {
                directory.read(key)
                reread()
            }
        }

    // What holds it.

    /** Does [action] if the current hold still offers it. Opening a session is up to the screen. */
    fun resolve(action: EpicHold.Action) {
        if (action !in hold?.actions.orEmpty()) return
        when (action) {
            is EpicHold.Action.OpenSession -> Unit
            EpicHold.Action.Approve -> if (settled(entry)) sendApproval()
            EpicHold.Action.LiftUsage -> update(EpicRunPatch(ignoreUsageCeiling = true))
            EpicHold.Action.OverrideBootstrap ->
                act(R.string.automation_bootstrap_failed) { server.overrideBootstrap(key.repo) }
            is EpicHold.Action.ContinueBase -> act(R.string.epic_base_action_failed) { server.overrideBase(key, action.hold) }
            EpicHold.Action.ResolveBase ->
                act(
                    R.string.epic_base_resolve_failed,
                    mapOf(
                        "busy" to R.string.epic_base_resolve_busy,
                        "not-conflicting" to R.string.epic_base_resolve_not_conflicting,
                    ),
                ) {
                    server.reworkBase(key)
                }
            is EpicHold.Action.ReleaseClaim ->
                act(R.string.drain_claims_failed, mapOf(EpicServer.CONFLICT to R.string.drain_claims_changed)) {
                    server.releaseClaim(key.repo, action.issue)
                }
        }
    }

    /** [known] says what some of the server's reasons mean. */
    private fun act(@StringRes failed: Int, known: Map<String, Int> = emptyMap(), request: suspend () -> Written<Unit>) =
        send(failed) {
            val result = request()
            lane.take(result, offline = { because(failed, it) }) { words(known[it.code] ?: failed) }
            if (result is Written.Done) {
                directory.read(key)
                reread()
            }
        }

    // What keeps it from starting on its own.

    /** Null until it was read. Stays when a later read fails. */
    var blockers by mutableStateOf<EpicAutoBlockers?>(null)
        private set

    /** The last read failed. */
    var blockersFailed by mutableStateOf(false)
        private set

    /** What the operator chose. */
    var picked by mutableStateOf<EpicAutoFixOption.Id?>(null)

    var applied by mutableStateOf<AppliedFix?>(null)
        private set

    /** Grows with every read and change, so that a late answer doesn't replace a newer one. */
    private var turn = 0

    fun readBlockers() {
        val mine = ++turn
        scope.launch {
            val read =
                try {
                    server.autoFix(key)
                } catch (_: ServerProblemException) {
                    null
                }
            if (mine != turn) return@launch
            blockersFailed = read == null
            if (read != null) blockers = read
        }
    }

    /** Applies the way out that is selected. */
    fun fix() {
        val option = blockers?.let { EpicAutoFix.selected(it, picked) } ?: return
        val request = EpicAutoFixRequest(option = EpicAutoFixRequest.Option.entries.firstOrNull { it.value == option.id.value } ?: return)
        send(R.string.epic_autofix_failed) {
            val result = change(R.string.epic_autofix_failed, request) ?: return@send
            applied = AppliedFix(EpicAutoFix.effect(option.changes, repoName), result.previous)
        }
    }

    fun undoFix() {
        val previous = applied?.previous ?: return
        send(R.string.epic_autofix_undo_failed) {
            change(R.string.epic_autofix_undo_failed, EpicAutoFixRequest(restore = previous)) ?: return@send
            applied = null
        }
    }

    private suspend fun change(@StringRes failed: Int, request: EpicAutoFixRequest): EpicAutoFixResult? {
        turn++
        val answer = server.applyFix(key, request)
        val stale = answer is Written.Refused && answer.code == EpicServer.CONFLICT
        val result = if (stale) null else take(failed, answer)
        if (stale) lane.fail(words(R.string.epic_autofix_unavailable))
        if (result == null) {
            picked = null
            readBlockers()
            return null
        }
        turn++
        blockers = result.blockers
        blockersFailed = false
        picked = null
        directory.read(key)
        reread()
        return result
    }

    // Where its children run.

    /** This server first. Without another one, and when that can't be read, there is nothing to choose. */
    var machines by mutableStateOf(emptyList<SessionHost>())
        private set

    fun readMachines() {
        scope.launch {
            machines =
                try {
                    server.machines(key.repo)
                } catch (_: ServerProblemException) {
                    emptyList()
                }
        }
    }
}
