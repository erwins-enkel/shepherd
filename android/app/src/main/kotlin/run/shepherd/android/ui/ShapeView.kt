package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.delay
import run.shepherd.android.R
import run.shepherd.android.api.models.ShapeRound
import run.shepherd.android.herd.Words
import run.shepherd.android.machines.Explanation
import run.shepherd.android.server.ShapeProblem
import run.shepherd.android.task.NewTask
import run.shepherd.android.task.ShapeProgress
import run.shepherd.android.task.ShapeSubject

/** Sharpens the prompt with a round of questions, and tells when that would help (`IOSShapeRound.swift`). */
@Composable
fun ShapeSection(task: NewTask, enabled: Boolean, onEngine: () -> Unit, onExplain: (Explanation) -> Unit) {
    val shaping = task.shaping
    val versions = task.draft.versions
    FlowRow {
        if (task.mode.shaped && !shaping.visible) {
            val hint = stringResource(R.string.newtask_shape_aria)
            TextButton(task::shape, enabled = enabled && task.canShape) {
                Text(stringResource(R.string.newtask_shape_label), Modifier.semantics { contentDescription = hint })
            }
        }
        versions?.texts?.indices?.forEach { version ->
            if (version != versions.shown)
                TextButton({ task.showVersion(version) }, enabled = enabled) {
                    Text(
                        when (version) {
                            0 -> stringResource(R.string.android_newtask_show_original)
                            versions.texts.lastIndex -> stringResource(R.string.android_newtask_show_brief)
                            else -> stringResource(R.string.android_newtask_show_version, (version + 1).toString())
                        }
                    )
                }
        }
    }
    if (task.coached)
        Explained(ShapeProgress.coachExplanation, onExplain) {
            Column(Modifier.weight(1f)) { StatusLine(stringResource(R.string.newtask_coach_hint), Palette.Amber) }
        }
    val subject = shaping.subject ?: return
    Card(Palette.Amber) {
        Title(stringResource(R.string.shape_heading))
        Engine(subject, enabled, onEngine, onExplain)
        if (shaping.running) Running(shaping.since)
        shaping.round?.let { Round(task, it, enabled, onExplain) }
        shaping.problem?.let { problem ->
            StatusLine(problemText(problem), Palette.Red)
            if (problem.recoverable) {
                WideButton(stringResource(R.string.shape_retry), enabled && task.canShape, onClick = task::shape)
                WideButton(stringResource(R.string.shape_start_plain), enabled && task.blocker == null) { task.start() }
            }
        }
        TextButton(task::discardShaping, enabled = enabled) { Text(stringResource(R.string.shape_discard)) }
    }
}

/** What shapes. A tap leads to where it is chosen. */
@Composable
private fun Engine(subject: ShapeSubject, enabled: Boolean, onEngine: () -> Unit, onExplain: (Explanation) -> Unit) {
    val engine = listOfNotNull(stringResource(providerLabel(subject.provider)), subject.model?.let { modelText(it, details = false) }).joinToString(" · ")
    val about = stringResource(R.string.shape_engine_aria, engine)
    Explained(ShapeProgress.engineExplanation(Words.Plain(engine)), onExplain) {
        TextButton(onEngine, Modifier.weight(1f, fill = false), enabled) { Text(engine, Modifier.semantics { contentDescription = about }) }
    }
}

@Composable
private fun Running(since: Long) {
    val seconds by
        produceState(0L, since) {
            while (true) {
                value = (System.currentTimeMillis() - since).coerceAtLeast(0) / 1000
                delay(1.seconds)
            }
        }
    Row(horizontalArrangement = Arrangement.SpaceBetween) {
        Column(Modifier.weight(1f)) { StatusLine(text(ShapeProgress.text(ShapeProgress.wait(seconds))), Palette.Amber) }
        // Not read out every second.
        Text(text(ShapeProgress.clock(seconds)), Modifier.clearAndSetSemantics {}, color = Palette.Muted)
    }
    LinearProgressIndicator(Modifier.fillMaxWidth())
    var paged by rememberSaveable { mutableIntStateOf(0) }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Turn("‹", stringResource(R.string.shape_tip_prev_aria)) { paged-- }
        Text(text(ShapeProgress.tip(seconds, paged)), Modifier.weight(1f), color = Palette.Muted)
        Turn("›", stringResource(R.string.shape_tip_next_aria)) { paged++ }
    }
}

@Composable
private fun Turn(sign: String, description: String, onClick: () -> Unit) =
    TextButton(onClick) { Text(sign, Modifier.semantics { contentDescription = description }) }

/** The brief so far and what is still to settle. */
@Composable
private fun Round(task: NewTask, round: ShapeRound, enabled: Boolean, onExplain: (Explanation) -> Unit) {
    round.verdict?.let { verdict ->
        val lines = listOfNotNull(ShapeProgress.style(verdict), ShapeProgress.missing(verdict))
        if (lines.isNotEmpty())
            Explained(ShapeProgress.verdictExplanation, onExplain) {
                Column(Modifier.weight(1f)) { for (line in lines) Text(text(line), color = Palette.Ink) }
            }
    }
    Part(R.string.shape_s_problem, listOf(round.draft.problem))
    Part(R.string.shape_s_outcome, listOf(round.draft.outcome))
    Part(R.string.shape_s_constraints, round.draft.constraints)
    Part(R.string.shape_s_nongoals, round.draft.nonGoals)
    val shaping = task.shaping
    val form = shaping.form ?: return
    val open = enabled && !shaping.composing
    if (form.questions.isNotEmpty())
        Text(stringResource(R.string.shape_questions_count, form.questions.size.toString()), color = Palette.Muted)
    for (question in form.questions) QuestionView(form, question, open)
    WideButton(stringResource(R.string.shape_use_brief), open && shaping.canUseBrief, onClick = task::useBrief)
}

@Composable
private fun Part(label: Int, lines: List<String>) {
    val said = lines.filter { it.isNotBlank() }
    if (said.isEmpty()) return
    Column {
        Text(stringResource(label), color = Palette.Muted)
        for (line in said) Text(if (said.size > 1) "• $line" else line, color = Palette.Ink)
    }
}

@Composable
private fun problemText(problem: ShapeProblem): String =
    when (problem) {
        ShapeProblem.EmptyPrompt -> stringResource(R.string.shape_err_empty_prompt)
        ShapeProblem.SpawnFailed -> stringResource(R.string.shape_err_spawn_failed)
        ShapeProblem.Unavailable -> stringResource(R.string.shape_err_unavailable)
        ShapeProblem.Timeout -> stringResource(R.string.shape_err_timeout)
        ShapeProblem.NoBrief -> stringResource(R.string.shape_err_compose)
        is ShapeProblem.Server -> messageText(message(problem.problem))
    }
