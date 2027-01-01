package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.ForgeKind
import run.shepherd.android.api.models.GitState
import run.shepherd.android.api.models.MergeMethod
import run.shepherd.android.api.models.PrHandoff
import run.shepherd.android.api.models.PrState
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.merge.MergeKind
import run.shepherd.android.merge.MergeRowRules
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.MergeStep
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/**
 * Merges one session's pull request, by a hold or through the sheet (`IOSSessionActions.swift`).
 *
 * What is merged is what was on the screen: the pull request is read again right before, and the server
 * gets the revision that was shown. Nothing is tried again by itself. Used on the main thread.
 */
class PrMerge(
    private val id: String,
    private val server: ActionServer,
    private val lane: ActionLane,
    private val current: () -> PrSituation?,
    /** A merge without a forge ends the session too. */
    private val onEnded: () -> Unit,
) {
    /** What the card showed when the finger went down. */
    private var pressed: GitState? = null

    /** What the sheet shows and confirms; null while it is unknown. */
    var candidate by mutableStateOf<GitState?>(null)
        private set

    var reading by mutableStateOf(false)
        private set

    /** False for a moment after the sheet has its facts, so that a tap meant for something else merges nothing. */
    private var armed by mutableStateOf(false)

    /** Null is the server's own choice. */
    var method by mutableStateOf<MergeMethod?>(null)
    var deleteBranch by mutableStateOf(true)

    /** A merge is on its way from here. */
    var sending by mutableStateOf(false)
        private set

    private var opening: Job? = null

    /** Forgets what was read when the screen goes away: it may be out of date by the next time. */
    fun leave() {
        pressed = null
        reset()
    }

    private fun reset() {
        opening?.cancel()
        candidate = null
        reading = false
        armed = false
    }

    /** Why [git] can't be merged; null when it can. */
    fun lock(git: GitState, at: PrSituation): Words? {
        val kind = at.kind(git)
        return when {
            !at.writable -> words(R.string.native_error_offline)
            !MergeRowRules.visible(git) || kind == MergeKind.Merged -> words(R.string.android_merge_changed)
            !at.reviewKnown -> words(R.string.native_merge_load_failed)
            kind != MergeKind.Ready -> MergeRowRules.blockedText(kind)
            !at.session.readyToMerge -> words(R.string.android_merge_not_ready)
            git.mergeGate?.handoff == PrHandoff.unknown_default_open_api -> words(R.string.android_merge_unknown_gate)
            else -> null
        }
    }

    /** The merge is free. Someone else's goes through the sheet, which names them. */
    val free: Boolean
        get() = !lane.busy && current()?.let { at -> at.git != null && lock(at.git, at) == null } == true

    val canHold: Boolean
        get() = free && !MergeConfirmations.isTakeover(current()?.git)

    /** The finger went down. What is on the screen now is what gets merged. */
    fun press() {
        pressed = current()?.git
    }

    fun held() {
        val shown = pressed ?: return
        pressed = null
        if (lane.busy) return
        val at = current() ?: return
        val git = at.git
        if (git == null || changed(shown, git)) return lane.fail(words(R.string.android_merge_changed))
        lock(git, at)?.let { return lane.fail(it) }
        if (MergeConfirmations.isTakeover(git)) return ask()
        lane.run { merge(shown, null, deleteBranch = true) }
    }

    /** Opens the sheet, which shows the pull request as it is now and asks. */
    fun ask() {
        if (!free) return
        method = null
        deleteBranch = true
        lane.open(ActionSheet.Merge)
        read()
    }

    /** Reads what the sheet shows. A refusal is spent once the operator asks for this. */
    fun read() {
        if (lane.busy || lane.sheet != ActionSheet.Merge) return
        lane.feedback = null
        reset()
        reading = true
        opening =
            lane.scope.launch {
                val git = readGit()
                reading = false
                // Closed meanwhile.
                if (lane.sheet != ActionSheet.Merge) return@launch
                val at = current()
                val lock =
                    when {
                        git == null || at == null -> words(R.string.native_merge_load_failed)
                        else -> lock(git, at)
                    }
                if (lock != null) return@launch lane.fail(lock)
                candidate = git
                delay(ARMING_MS)
                armed = true
            }
    }

    val canConfirm: Boolean
        get() {
            val git = candidate ?: return false
            return armed && !lane.busy && current()?.let { lock(git, it) } == null
        }

    fun confirm() {
        val shown = candidate
        if (shown == null || !canConfirm) return
        val method = method
        val deleteBranch = deleteBranch
        // A confirmation counts once, whatever comes of it.
        armed = false
        lane.run {
            if (merge(shown, method, deleteBranch)) lane.sheet = null else candidate = null
        }
    }

    /** Merges exactly [shown]. False when it didn't, after saying why. */
    private suspend fun merge(shown: GitState, method: MergeMethod?, deleteBranch: Boolean): Boolean {
        sending = true
        try {
            // The server doesn't look at the checks, so the last look at them is here.
            val fresh = readGit()
            val at = current()
            val refusal =
                when {
                    fresh == null || at == null -> words(R.string.native_merge_load_failed)
                    changed(shown, fresh) -> words(R.string.android_merge_changed)
                    else -> lock(fresh, at)
                }
            if (refusal != null) {
                lane.fail(refusal)
                lane.refresh()
                return false
            }
            return when (val result = server.merge(id, MergeConfirmations.payload(shown), method, deleteBranch)) {
                is Written.Done ->
                    when (val step = result.value) {
                        MergeStep.Merged -> merged(shown)
                        MergeStep.InProgress -> {
                            lane.warn(words(R.string.android_merge_in_progress))
                            lane.refresh()
                            true
                        }
                        is MergeStep.Unclear -> settle(shown, step.reason)
                    }
                Written.Lost -> settle(shown, null)
                else -> {
                    lane.take(result) { refused(it) }
                    false
                }
            }
        } finally {
            sending = false
        }
    }

    private fun merged(shown: GitState): Boolean {
        lane.done(words(R.string.prbadge_merged_toast, shown.number ?: "?"))
        lane.refresh()
        if (shown.kind == ForgeKind.local) onEnded()
        return true
    }

    /** The merge may have gone through all the same, or met another revision: the pull request says which. */
    private suspend fun settle(shown: GitState, reason: String?): Boolean {
        val now = readGit()
        if (now?.state == PrState.merged) return merged(shown)
        when {
            now == null -> lane.warn(words(R.string.android_plan_unconfirmed))
            changed(shown, now) -> lane.fail(words(R.string.android_merge_changed))
            // Without an answer it may still be running.
            reason == null -> lane.warn(words(R.string.android_plan_unconfirmed))
            else -> lane.fail(words(R.string.mergeconfirm_failed, reason))
        }
        lane.refresh()
        return false
    }

    private fun refused(refusal: Written.Refused): Words =
        when (refusal.code) {
            "merge_confirm_stale",
            "pr_already_merged",
            "pr_already_closed",
            "pr_not_found" -> words(R.string.android_merge_changed)
            "merge_confirm_required" -> words(R.string.mergeconfirm_required)
            "base_already_merged" -> words(R.string.gitrail_merge_failed_base_merged)
            "stack_untested" -> words(R.string.gitrail_merge_failed_stack_untested)
            "merge_not_ready" -> words(R.string.gitrail_merge_failed_not_ready)
            else -> words(R.string.mergeconfirm_failed, refusal.reason)
        }

    /** What the operator would be confirming is no longer what they saw. */
    private fun changed(shown: GitState, now: GitState): Boolean =
        now.state != shown.state ||
            now.number != shown.number ||
            MergeConfirmations.payload(now) != MergeConfirmations.payload(shown)

    /** Null when it can't be read. */
    private suspend fun readGit(): GitState? =
        try {
            server.git(id)
        } catch (_: ServerProblemException) {
            null
        }

    private companion object {
        /** As on the iPhone. */
        const val ARMING_MS = 350L
    }
}
