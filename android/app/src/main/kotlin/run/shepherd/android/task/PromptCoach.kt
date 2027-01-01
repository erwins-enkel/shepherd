package run.shepherd.android.task

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration.Companion.milliseconds
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Tells when a prompt names a fix before the problem (`PromptCoachModel.swift`). It is only a hint: a check
 * that fails shows nothing, and no text is checked twice.
 */
class PromptCoach(
    /** False also when it couldn't be checked. */
    private val prescribes: suspend (prompt: String) -> Boolean,
    private val scope: CoroutineScope,
) {
    private var current by mutableStateOf<String?>(null)
    private val answers = mutableStateMapOf<String, Boolean>()
    private var waiting: Job? = null

    val visible: Boolean
        get() = current?.let { answers[it] } == true

    fun update(prompt: String, applies: Boolean) {
        val text = prompt.trim().takeIf { applies && it.length >= MIN_LENGTH }
        if (text == current) return
        current = text
        waiting?.cancel()
        if (text == null || text in answers) return
        waiting =
            scope.launch {
                delay(SETTLED)
                answers[text] = false
                // An edit doesn't make this answer wrong: it belongs to its text.
                scope.launch { answers[text] = prescribes(text) }
            }
    }

    private companion object {
        const val MIN_LENGTH = 40
        val SETTLED = 1500.milliseconds
    }
}
