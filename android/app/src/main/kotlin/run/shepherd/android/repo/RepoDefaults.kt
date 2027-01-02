package run.shepherd.android.repo

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import run.shepherd.android.api.models.PrState
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.SessionStatus
import run.shepherd.android.herd.HerdData
import run.shepherd.android.server.FeedState
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.ServerProblemException

/**
 * The settings a session goes by when it has none of its own, for the repositories with an open pull request.
 * Each is read once, and again after the connection was lost or the operator asked for fresh data.
 */
class RepoDefaults(
    private val read: suspend (path: String) -> RepoConfig,
    private val feed: Flow<FeedState>,
    private val scope: CoroutineScope,
) {
    private val known = MutableStateFlow(emptyMap<String, RepoConfig?>())

    /** By the path of the repository. Without an entry it is still being read, and null couldn't be. */
    val state: StateFlow<Map<String, RepoConfig?>> = known.asStateFlow()

    fun follow() {
        scope.launch {
            val asked = mutableSetOf<String>()
            var current = false
            feed.collect { state ->
                val now = state.live && !state.refreshing
                if (now && !current) asked.clear()
                current = now
                if (now) for (path in wanted(state.herd)) if (asked.add(path)) load(path)
            }
        }
    }

    /** [config] was just read or saved elsewhere in the app. */
    fun learn(path: String, config: RepoConfig) = known.update { it + (path to config) }

    private fun load(path: String) {
        scope.launch {
            val config =
                try {
                    read(path)
                } catch (_: ServerProblemException) {
                    null
                } catch (_: RefusedException) {
                    null
                }
            known.update { it + (path to config) }
        }
    }

    companion object {
        fun wanted(herd: HerdData): Set<String> =
            herd.sessions
                .filter { it.status != SessionStatus.archived && herd.git[it.id]?.state == PrState.`open` }
                .mapTo(mutableSetOf()) { it.repoPath }
    }
}
