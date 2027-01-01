package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.Written

/** What became of the last action. */
data class Feedback(val text: Words, val tone: Tone) {
    enum class Tone { Done, Warning, Failed }
}

enum class ActionSheet { Rename, Amend, Relaunch, RelaunchTrusted, ContinueWith, End, Merge, Comments, ClosePr, RequestReview }

/** One session's actions run one at a time and share their outcome and their sheet. Used on the main thread. */
class ActionLane(
    val current: () -> ActionSituation?,
    /** Reads the list again, so that it shows what the server says. */
    val refresh: () -> Unit,
    val scope: CoroutineScope,
) {
    var busy by mutableStateOf(false)
        private set

    var feedback by mutableStateOf<Feedback?>(null)

    var sheet by mutableStateOf<ActionSheet?>(null)

    /** The situation if [action] can run now. */
    fun ready(action: SessionAction): ActionSituation? =
        current()?.takeIf { !busy && action in ActionRules.offered(it) }

    fun open(sheet: ActionSheet) {
        feedback = null
        this.sheet = sheet
    }

    /** What is being sent can't be taken back, so its sheet stays. */
    fun dismiss() {
        if (busy) return
        feedback = null
        sheet = null
    }

    /** Grows whenever the screen that shows this goes away. */
    var visit = 0
        private set

    /** The screen is gone, and its sheet with it, even if something is on the way. The outcome stays. */
    fun leave() {
        visit++
        sheet = null
    }

    fun run(work: suspend () -> Unit) {
        if (busy) return
        busy = true
        feedback = null
        scope.launch {
            try {
                work()
            } finally {
                busy = false
            }
        }
    }

    fun done(text: Words) {
        feedback = Feedback(text, Feedback.Tone.Done)
    }

    fun warn(text: Words) {
        feedback = Feedback(text, Feedback.Tone.Warning)
    }

    fun fail(text: Words) {
        feedback = Feedback(text, Feedback.Tone.Failed)
    }

    /** The answer, or null after saying why there is none. */
    fun <T> take(
        result: Written<T>,
        offline: (reason: Words) -> Words = { words(R.string.native_actions_failed, it) },
        refused: (Written.Refused) -> Words,
    ): T? {
        when (result) {
            is Written.Done -> return result.value
            is Written.Refused -> fail(result.notPassedOn ?: refused(result))
            Written.Offline -> fail(offline(words(R.string.native_error_offline)))
            Written.Lost -> warn(words(R.string.android_plan_unconfirmed))
        }
        refresh()
        return null
    }
}
