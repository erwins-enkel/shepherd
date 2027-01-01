package run.shepherd.android.updates

import kotlin.time.Duration.Companion.hours
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** The store this app was installed from. */
interface AppStore {
    /** False for a build from source: the store knows nothing about it. */
    val installedFromIt: Boolean

    /**
     * The version code of a newer app, null when there is none.
     *
     * @throws AppStoreException when the store didn't say
     */
    suspend fun newer(): Int?
}

class AppStoreException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** Whether the store has a newer version of this app. It only tells; the store's page installs. */
class AppUpdate(
    private val store: AppStore,
    dismissed: Int?,
    private val saveDismissed: (Int) -> Unit,
    private val now: () -> Long,
) {
    sealed interface Answer {
        /** Not asked yet. */
        data object Unknown : Answer

        data object NotFromStore : Answer

        data object Current : Answer

        data class Available(val version: Int) : Answer

        /** Not the same as [Current]. */
        data object Failed : Answer
    }

    data class State(val answer: Answer, val dismissed: Int?) {
        /** Dismissed for one version, the hint comes back with the next. */
        val hint: Boolean
            get() = answer is Answer.Available && answer.version != dismissed
    }

    private val mutableState = MutableStateFlow(State(if (store.installedFromIt) Answer.Unknown else Answer.NotFromStore, dismissed))
    val state: StateFlow<State> = mutableState.asStateFlow()

    private var answeredAt: Long? = null

    /** Asks whenever the app comes to the foreground. */
    fun follow(foreground: Flow<Boolean>, scope: CoroutineScope) {
        if (store.installedFromIt) scope.launch { foreground.distinctUntilChanged().collect { if (it) check() } }
    }

    /** A failed check is made up for the next time, an answer counts for [INTERVAL]. */
    private suspend fun check() {
        val last = answeredAt
        // A clock that was set back doesn't put the next check off.
        if (last != null && now() - last in 0..<INTERVAL.inWholeMilliseconds) return
        val answer =
            try {
                val newer = store.newer()
                answeredAt = now()
                if (newer == null) Answer.Current else Answer.Available(newer)
            } catch (_: AppStoreException) {
                Answer.Failed
            }
        // A version that was there is still there.
        mutableState.update { if (answer == Answer.Failed && it.answer is Answer.Available) it else it.copy(answer = answer) }
    }

    fun dismiss() {
        val version = (state.value.answer as? Answer.Available)?.version ?: return
        mutableState.update { it.copy(dismissed = version) }
        saveDismissed(version)
    }

    companion object {
        val INTERVAL = 6.hours
    }
}
