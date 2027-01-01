package run.shepherd.android.actions

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import run.shepherd.android.R
import run.shepherd.android.api.models.ClearMergedPreview
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.server.ActionServer
import run.shepherd.android.server.ServerProblemException
import run.shepherd.android.server.Written

/** Ends all merged sessions after saying what goes with them (`IOSClearMergedCaution.swift`). */
class ClearMerged(
    private val server: ActionServer,
    private val serverName: () -> String,
    private val live: () -> Boolean,
    private val refresh: () -> Unit,
    private val scope: CoroutineScope,
) {
    /** The sessions the operator is asked about, and nothing but those end. */
    data class Question(val ids: List<String>, val lines: List<Words>)

    var question by mutableStateOf<Question?>(null)
        private set

    var busy by mutableStateOf(false)
        private set

    var feedback by mutableStateOf<Feedback?>(null)

    private var visit = 0

    fun ask(ids: List<String>) {
        if (ids.isEmpty()) return
        val visit = visit
        run {
            val preview =
                try {
                    server.mergedPreview()
                } catch (_: ServerProblemException) {
                    null
                }
            if (visit == this.visit) question = Question(ids, listOf(words(R.string.clearmerged_desc, ids.size)) + cautions(ids, preview, serverName()))
        }
    }

    /** Also when the list goes away: the question must not come up later by itself. */
    fun cancel() {
        visit++
        question = null
    }

    fun confirm() {
        val ids = question?.ids ?: return
        // The question stays until it can be answered.
        if (busy || !live()) return
        question = null
        run {
            when (val result = server.clearMerged(ids)) {
                is Written.Done -> {
                    val left = ids.count { it !in result.value.cleared }
                    if (left > 0) say(words(R.string.android_clearmerged_left, left), Feedback.Tone.Failed)
                }
                is Written.Refused -> fail(Words.Plain(result.reason))
                Written.Offline -> fail(words(R.string.native_error_offline))
                Written.Lost -> say(words(R.string.android_plan_unconfirmed), Feedback.Tone.Warning)
            }
            refresh()
        }
    }

    private fun run(work: suspend () -> Unit) {
        if (busy || !live()) return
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

    private fun fail(reason: Words) =
        say(words(R.string.android_clearmerged_failed, reason), Feedback.Tone.Failed)

    private fun say(text: Words, tone: Feedback.Tone) {
        feedback = Feedback(text, tone)
    }

    companion object {
        /** What the operator should know first. Without a [preview] nothing is known about the processes on [server]. */
        fun cautions(ids: List<String>, preview: ClearMergedPreview?, server: String): List<Words> {
            if (preview == null) return listOf(words(R.string.native_ios_clearmerged_preview_failed, server))
            val leftovers = ids.sumOf { preview.leftoversById?.get(it) ?: 0L }
            return listOfNotNull(
                words(R.string.clearmerged_leftovers, leftovers).takeIf { leftovers > 0 },
                words(R.string.clearmerged_probes_unavailable)
                    .takeIf { preview.localProbesUnavailable ?: preview.probesUnavailable },
            )
        }
    }
}
