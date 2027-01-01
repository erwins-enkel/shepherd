package run.shepherd.android.epics

import androidx.annotation.StringRes
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.actions.ActionLane
import run.shepherd.android.actions.Feedback
import run.shepherd.android.api.models.CompletedEpic
import run.shepherd.android.api.models.EpicLandingState
import run.shepherd.android.herd.words
import run.shepherd.android.queues.Shown
import run.shepherd.android.server.EpicServer
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.LandingAction
import run.shepherd.android.server.SessionFeed
import run.shepherd.android.server.Versioned
import run.shepherd.android.server.Written

/**
 * Epics whose children are all through: those to land, those to confirm, and the history
 * (`CompletedEpicsModel.swift`). A row stays until the server takes it away. Used on the main thread.
 */
class CompletedEpics(
    private val server: EpicServer,
    private val feed: StateFlow<FeedState>,
    /** How often each kind of change was announced ([SessionFeed.news]). */
    news: Flow<Map<String, Long>>,
    private val reread: () -> Unit,
    private val scope: CoroutineScope,
) {
    val history = Shown(scope, emptyList<CompletedEpic>()) { Versioned.New(server.history(), null) }

    /** The history is on the screen. */
    private var showing = false

    /** Being landed: from the tap until the row says something else. */
    var landing by mutableStateOf(emptySet<EpicKey>())
        private set

    private val lanes = mutableMapOf<EpicKey, ActionLane>()

    init {
        scope.launch {
            // The row that was tapped is no longer open.
            feed.map { it.herd.completedEpics }.distinctUntilChanged().collect { rows ->
                landing =
                    landing.filterTo(mutableSetOf()) { key ->
                        rows.orEmpty().any { it.key == key && it.landingState == EpicLandingState.`open` }
                    }
            }
        }
        scope.launch {
            val changes = news.map { all -> CHANGES.map { all[it] } }.distinctUntilChanged()
            changes.collect { if (showing) history.read() }
        }
        scope.launch {
            // Changes may have been missed without a connection.
            feed.map { it.live }.distinctUntilChanged().collect { if (it && showing) history.read() }
        }
    }

    fun showHistory() {
        showing = true
        history.read()
    }

    fun hideHistory() {
        showing = false
        history.rest()
    }

    private fun lane(key: EpicKey) =
        lanes.getOrPut(key) {
            ActionLane(
                { null },
                {
                    reread()
                    if (showing) history.read()
                },
                scope,
            )
        }

    fun busy(key: EpicKey): Boolean = lane(key).busy

    fun feedback(key: EpicKey): Feedback? = lane(key).feedback

    fun clearFeedback(key: EpicKey) {
        lane(key).feedback = null
    }

    /** Does [action] with [epic] as it was shown. Only what the server last called ready can be landed. */
    fun settle(epic: CompletedEpic, action: LandingAction) {
        val key = epic.key
        val lane = lane(key)
        if (lane.busy || key in landing) return
        val land = action == LandingAction.Land
        if (land) {
            val current = feed.value.herd.completedEpics?.firstOrNull { it.key == key }
            if (current == null || !LandingStatus(current).canLand || current.landingPrNumber != epic.landingPrNumber) return
        }
        lane.run {
            if (!feed.value.live) return@run lane.fail(words(R.string.native_actions_failed, words(R.string.native_error_offline)))
            if (land) landing += key
            val result = server.settle(key, action)
            if (land && result !is Written.Done) landing -= key
            lane.take(result) { words(REFUSED[it.code] ?: failed(action)) } ?: return@run
            lane.refresh()
        }
    }

    @StringRes
    private fun failed(action: LandingAction): Int =
        when (action) {
            LandingAction.Land -> R.string.integrated_epics_land_failed
            LandingAction.Dismiss -> R.string.integrated_epics_dismiss_failed
            LandingAction.Acknowledge -> R.string.succeeded_epics_ack_failed
            LandingAction.AckMigrations -> R.string.integrated_epics_ack_migrations_failed
            LandingAction.ResolveConflicts -> R.string.integrated_epics_resolve_conflicts_failed
            LandingAction.RepairCi -> R.string.integrated_epics_repair_ci_failed
        }

    private companion object {
        val CHANGES = listOf(SessionFeed.EPIC_COMPLETED, SessionFeed.EPIC_CLEARED)

        /** What the server's reasons for not starting an agent mean. */
        val REFUSED =
            mapOf(
                "repairing" to R.string.integrated_epics_resolve_conflicts_repairing,
                "not-conflicting" to R.string.integrated_epics_resolve_conflicts_not_conflicting,
            )
    }
}
