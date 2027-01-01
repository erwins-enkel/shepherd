package run.shepherd.android

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/** The app icon's menu (`res/xml/shortcuts.xml`), in its order. */
enum class QuickAction(val action: String) {
    DictateTask("run.shepherd.android.DICTATE_TASK"),
    NewTask("run.shepherd.android.NEW_TASK"),
}

/**
 * Keeps a chosen quick action until a server can show New Task: on a cold start it is there before any server
 * is (`IOSQuickActions.swift`). It lives in the app and never in an intent, which other apps could send too.
 */
class QuickActions {
    var pending by mutableStateOf<QuickAction?>(null)
        private set

    /** New Task is open and should start recording. */
    var dictationRequested by mutableStateOf(false)
        private set

    fun receive(action: String?): Boolean {
        pending = QuickAction.entries.firstOrNull { it.action == action } ?: return false
        return true
    }

    /** New Task is on the screen, or about to be. */
    fun opened() {
        val action = pending ?: return
        pending = null
        dictationRequested = action == QuickAction.DictateTask
    }

    /** True once per request, and only while a recording can start. */
    fun consumeDictation(eligible: Boolean): Boolean {
        if (!eligible || !dictationRequested) return false
        dictationRequested = false
        return true
    }

    /** New Task is closed, or its task is on the way. */
    fun closed() {
        dictationRequested = false
    }

    /** What is left when the app leaves the screen must not happen on a later return. */
    fun reset() {
        pending = null
        dictationRequested = false
    }
}
