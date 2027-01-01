package run.shepherd.android.repo

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.server.RefusedException
import run.shepherd.android.server.RepoSave
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException

/** Why something could not be read. */
sealed interface ReadProblem {
    data class Server(val problem: ServerProblem) : ReadProblem

    /** Shepherd said no, in its own words. */
    data class Refused(val reason: String) : ReadProblem
}

/** Why a change isn't known to be saved. */
sealed interface SaveProblem {
    /** Nothing was changed. */
    data class Refused(val reason: String) : SaveProblem

    /** Nothing was changed. */
    data object Offline : SaveProblem

    /** It may be saved, or only in part. [reason] is what the server said, if it said anything. */
    data class Unclear(val reason: String?) : SaveProblem
}

/**
 * One thing that is read from the server and changed there. It shows only what the server sent, and one
 * request runs at a time. Used from the main thread only.
 */
abstract class RepoState<T>(private val scope: CoroutineScope) {
    /** Null until it was read once. */
    var value by mutableStateOf<T?>(null)
        protected set

    /** Why [value] is missing or may be out of date. */
    var loadProblem by mutableStateOf<ReadProblem?>(null)
        private set

    /** Stays until it is closed or something else is saved. */
    var saveProblem by mutableStateOf<SaveProblem?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    /** Nobody changes a value that may not be the real one any more. */
    val editable: Boolean
        get() = value != null && loadProblem == null && !busy

    protected abstract suspend fun fetch(): T

    /** [value] is new. */
    protected open fun adopted(value: T) {}

    fun load() = run { read() }

    fun dismissSaveProblem() {
        saveProblem = null
    }

    protected fun adopt(new: T) {
        value = new
        loadProblem = null
        adopted(new)
    }

    private fun run(block: suspend () -> Unit) {
        if (busy) return
        busy = true
        scope.launch {
            block()
            busy = false
        }
    }

    private suspend fun read() {
        try {
            adopt(fetch())
        } catch (e: ServerProblemException) {
            loadProblem = ReadProblem.Server(e.problem)
        } catch (e: RefusedException) {
            loadProblem = ReadProblem.Refused(e.reason)
        }
    }

    /** Sends a change once. After an unclear end, what the server has now is read again. */
    protected fun <R> save(send: suspend () -> RepoSave<R>, reread: Boolean = false, done: (R) -> Unit) {
        if (!editable) return
        saveProblem = null
        run {
            when (val result = send()) {
                is RepoSave.Done -> {
                    done(result.value)
                    if (reread) read()
                }
                is RepoSave.Refused -> saveProblem = SaveProblem.Refused(result.reason)
                RepoSave.Offline -> saveProblem = SaveProblem.Offline
                is RepoSave.Unclear -> {
                    saveProblem = SaveProblem.Unclear(result.reason)
                    read()
                }
            }
        }
    }
}
