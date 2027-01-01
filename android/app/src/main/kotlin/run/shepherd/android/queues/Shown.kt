package run.shepherd.android.queues

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import run.shepherd.android.server.ServerProblem
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Versioned

/**
 * One thing the server is asked for, and what is known of it. It is read one at a time; what changes during a
 * read is read once more after it. Used on the main thread.
 */
class Shown<T>(
    private val scope: CoroutineScope,
    initial: T,
    /** Gets the version that is already here. */
    private val request: suspend (etag: String?) -> Versioned<T>,
) {
    /** Stays when a later read fails. */
    var value by mutableStateOf(initial)
        private set

    /** The server was heard at least once. Until then [value] says nothing. */
    var loaded by mutableStateOf(false)
        private set

    /** Why the last read failed. */
    var problem by mutableStateOf<ServerProblem?>(null)
        private set

    var loading by mutableStateOf(false)
        private set

    private var etag: String? = null
    private var again = false
    private var job: Job? = null

    /** The job ends once nothing is left to read. */
    fun read(): Job {
        job?.takeIf { loading }?.let {
            again = true
            return it
        }
        loading = true
        return scope
            .launch {
                try {
                    do {
                        again = false
                        readOnce()
                    } while (again)
                } finally {
                    loading = false
                }
            }
            .also { job = it }
    }

    private suspend fun readOnce() {
        try {
            when (val answer = request(etag)) {
                is Versioned.New -> {
                    value = answer.value
                    etag = answer.etag
                }
                Versioned.Same -> Unit
            }
            loaded = true
            problem = null
        } catch (e: ServerProblemException) {
            problem = e.problem
        }
    }

    /** Nobody looks any more: what is on its way still counts, but nothing follows it. */
    fun rest() {
        again = false
    }

    /** What the server answered to a change. */
    fun take(value: T) {
        this.value = value
        etag = null
    }

    fun fail(problem: ServerProblem) {
        this.problem = problem
    }
}
