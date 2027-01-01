package run.shepherd.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonElement
import run.shepherd.android.R
import run.shepherd.android.api.models.PendingRepoConfig
import run.shepherd.android.epics.EpicRules
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.words
import run.shepherd.android.repo.BotCheck
import run.shepherd.android.repo.ReadProblem
import run.shepherd.android.repo.RepoRule
import run.shepherd.android.repo.RepoState
import run.shepherd.android.repo.ReviewRules
import run.shepherd.android.repo.SaveProblem
import run.shepherd.android.repo.SearchEntry
import run.shepherd.android.repo.SettingSource
import run.shepherd.android.repo.matching
import run.shepherd.android.repo.valueWords

@Composable
fun problemText(problem: ReadProblem): String =
    when (problem) {
        is ReadProblem.Server -> messageText(message(problem.problem))
        is ReadProblem.Refused -> problem.reason
    }

@Composable
fun problemText(problem: SaveProblem): String =
    when (problem) {
        is SaveProblem.Refused -> stringResource(R.string.android_repo_save_refused, problem.reason)
        SaveProblem.Offline -> stringResource(R.string.android_repo_save_refused, stringResource(R.string.native_error_offline))
        is SaveProblem.Unclear ->
            problem.reason?.let { stringResource(R.string.android_repo_save_partly, it) }
                ?: stringResource(R.string.android_repo_save_unconfirmed)
    }

/** Loads on opening. [content] only shows once there is something real to show. */
@Composable
fun <T : Any> Loaded(state: RepoState<T>, content: @Composable (T) -> Unit) {
    LaunchedEffect(state) { state.load() }
    val value = state.value
    state.loadProblem?.let { problem ->
        StatusLine(problemText(problem), Palette.Red)
        if (value != null) Line(stringResource(R.string.android_repo_stale), Palette.Amber)
        WideButton(stringResource(R.string.common_retry), enabled = !state.busy, onClick = state::load)
    }
    if (value != null) content(value) else if (state.loadProblem == null) Loading()
}

/** What became of a save that isn't known to have worked. */
@Composable
fun SaveProblemView(state: RepoState<*>) {
    val problem = state.saveProblem ?: return
    val unclear = problem is SaveProblem.Unclear
    StatusLine(problemText(problem), if (unclear) Palette.Amber else Palette.Red)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        if (unclear) TextButton(state::load, enabled = !state.busy) { Text(stringResource(R.string.native_repo_reload)) }
        TextButton(state::dismissSaveProblem) { Text(stringResource(R.string.automation_layers_dismiss)) }
    }
}

/** What a setting says besides its value. */
class RowInfo(
    val name: String,
    val source: SettingSource? = null,
    val description: String? = null,
    /** Why it can't be changed. */
    val lock: String? = null,
    /** More about its value, for instance what is saved while a draft is shown. */
    val note: String? = null,
    /** What an open pull request would change about it, by field. */
    val proposed: Map<String, JsonElement> = emptyMap(),
)

@Composable
private fun RowTexts(info: RowInfo, modifier: Modifier = Modifier) =
    Column(modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Line(info.name)
        info.note?.let { Line(it, Palette.Amber, small = true) }
        info.source?.let { Line(stringResource(it.label), Palette.Muted, small = true) }
        info.description?.let { Line(it, Palette.Muted, small = true) }
        if (info.proposed.isNotEmpty()) Line(stringResource(R.string.reposettings_pending_status), Palette.Amber, small = true)
        for ((key, value) in info.proposed) {
            val rule = RepoRule.of(key)
            val field = rule?.let { stringResource(it.label) } ?: key
            Line(stringResource(R.string.reposettings_pending_value, field, text(valueWords(rule, value))), Palette.Amber, small = true)
        }
        info.lock?.let { Line(it, Palette.Amber, small = true) }
    }

@Composable
fun SwitchRow(info: RowInfo, on: Boolean, enabled: Boolean, onPick: (Boolean) -> Unit) {
    val open = enabled && info.lock == null
    Row(
        Modifier.fillMaxWidth()
            .toggleable(on, enabled = open, role = Role.Switch, onValueChange = onPick)
            .heightIn(min = 48.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RowTexts(info, Modifier.weight(1f))
        Switch(on, null, enabled = open)
    }
}

/** One of several choices. [options] are values with what they are called; a value that isn't among them is shown as it is. */
@Composable
fun PickRow(
    info: RowInfo,
    options: List<Pair<String, String>>,
    selected: String?,
    enabled: Boolean,
    /** Those that can't be picked right now. */
    closed: Set<String> = emptySet(),
    onPick: (String) -> Unit,
) =
    Column(Modifier.fillMaxWidth()) {
        RowTexts(info)
        val known = options.any { it.first == selected }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!known && selected != null) Pick(selected, true, "${info.name} $selected", enabled = false) {}
            for ((value, label) in options)
                Pick(label, value == selected, "${info.name} $label", enabled && info.lock == null && value !in closed) {
                    if (value != selected) onPick(value)
                }
        }
    }

/** Saved with each step. */
@Composable
fun StepRow(info: RowInfo, value: String, enabled: Boolean, less: (() -> Unit)?, more: (() -> Unit)?) =
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        RowTexts(info, Modifier.weight(1f))
        @Composable
        fun Step(sign: String, step: (() -> Unit)?) =
            TextButton({ step?.invoke() }, enabled = enabled && step != null) {
                Text(sign, Modifier.semantics { contentDescription = "${info.name} $sign" })
            }
        Step("−", less)
        Text(value, color = Palette.Ink)
        Step("+", more)
    }

@Composable
fun TextRow(info: RowInfo, value: String, enabled: Boolean, onType: (String) -> Unit) =
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        RowTexts(info)
        PlainField(value, info.name, null, enabled, onType)
    }

/** For names and logins: nothing is corrected. */
@Composable
fun PlainField(value: String, label: String, placeholder: String?, enabled: Boolean, onType: (String) -> Unit) =
    OutlinedTextField(
        value,
        onType,
        Modifier.fillMaxWidth(),
        enabled = enabled,
        label = { Text(label) },
        placeholder = placeholder?.let { { Text(it) } },
        singleLine = true,
        keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false),
    )

/** Replies go out under the operator's name, so switching it on asks first. */
@Composable
fun ResolveRow(info: RowInfo, on: Boolean, enabled: Boolean, onPick: (Boolean) -> Unit) {
    var asking by rememberSaveable { mutableStateOf(false) }
    SwitchRow(info, on, enabled) { if (it) asking = true else onPick(false) }
    if (asking) {
        val sections = ReviewRules.resolveSections.map { (label, text) -> "${stringResource(label)}: ${stringResource(text)}" }
        Explanation(
            stringResource(R.string.tooltip_review_resolve_title),
            listOf(stringResource(R.string.tooltip_review_resolve_summary)) + sections,
            stringResource(R.string.reposettings_review_resolve_name),
            onConfirm = { onPick(true) },
        ) {
            asking = false
        }
    }
}

/** [confirm] is null when there is nothing to decide. */
@Composable
fun Explanation(title: String, paragraphs: List<String>, confirm: String?, onConfirm: () -> Unit = {}, onClose: () -> Unit) =
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title) },
        text = { Scrolling { for (paragraph in paragraphs) Text(paragraph) } },
        confirmButton = {
            if (confirm != null)
                TextButton({
                    onClose()
                    onConfirm()
                }) {
                    Text(confirm)
                }
        },
        dismissButton = {
            TextButton(onClose) { Text(stringResource(if (confirm == null) R.string.common_close else R.string.common_cancel)) }
        },
    )

/** The bots whose comments count. A typed one stays in its field until it is in the list. */
@Composable
fun BotsRow(info: RowInfo, bots: List<String>, enabled: Boolean, onSave: (List<String>) -> Unit) {
    var typed by rememberSaveable { mutableStateOf("") }
    var wrong by remember { mutableStateOf<BotCheck.Invalid?>(null) }
    var sent by rememberSaveable { mutableStateOf<String?>(null) }
    LaunchedEffect(bots, sent) {
        if (sent != null && sent in bots) {
            typed = ""
            sent = null
        }
    }
    val open = enabled && info.lock == null
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        RowTexts(info)
        if (bots.isEmpty()) Line(stringResource(R.string.reposettings_review_bots_empty), Palette.Muted, small = true)
        for (bot in bots)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text("@$bot", Modifier.weight(1f), color = Palette.Ink)
                val remove = stringResource(R.string.reposettings_review_bots_remove, bot)
                TextButton({ onSave(bots - bot) }, enabled = open) { Text("✕", Modifier.semantics { contentDescription = remove }) }
            }
        PlainField(
            typed,
            stringResource(R.string.reposettings_review_bots_name),
            stringResource(R.string.reposettings_review_bots_placeholder),
            open,
        ) {
            typed = it
            wrong = null
        }
        wrong?.let { StatusLine(stringResource(it.text), Palette.Red) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            TextButton(
                {
                    when (val check = ReviewRules.checkBot(typed, bots)) {
                        is BotCheck.Invalid -> wrong = check
                        is BotCheck.Valid -> {
                            sent = check.login
                            onSave(bots + check.login)
                        }
                    }
                },
                enabled = open,
            ) {
                Text(stringResource(R.string.reposettings_review_bots_add))
            }
            if (!ReviewRules.isPreset(bots))
                TextButton({ onSave(ReviewRules.presetBots) }, enabled = open) {
                    Text(stringResource(R.string.reposettings_review_bots_reset))
                }
        }
        if (ReviewRules.isPreset(bots)) Line(stringResource(R.string.reposettings_review_bots_default), Palette.Muted, small = true)
    }
}

/** The pull request that holds changes back. Only a link to a web page can be opened. */
@Composable
fun PendingLink(number: Long, url: String?) {
    val open = rememberLinkOpener()
    val label = stringResource(R.string.native_repo_pending_pr, number.toString())
    val safe = EpicRules.safeUrl(url)
    if (safe == null) Line(label, Palette.Amber) else TextButton({ open(safe) }) { Text(label) }
}

@Composable
fun PendingView(pending: PendingRepoConfig?) {
    if (pending == null) return
    Line(stringResource(R.string.reposettings_pending_summary), Palette.Amber)
    PendingLink(pending.number, pending.url)
}

/** Where each setting is on the screen, and the one to go to. */
class Anchors<T> {
    private val places = mutableMapOf<T, BringIntoViewRequester>()
    var target by mutableStateOf<T?>(null)

    fun at(setting: T): BringIntoViewRequester = places.getOrPut(setting) { BringIntoViewRequester() }

    @Composable
    fun Follow() {
        val to = target ?: return
        LaunchedEffect(to) {
            // The settings replace the search results first.
            withFrameNanos {}
            withFrameNanos {}
            at(to).bringIntoView()
            target = null
        }
    }
}

@Composable
fun <T> Anchored(anchors: Anchors<T>, setting: T, content: @Composable () -> Unit) =
    Column(
        Modifier.fillMaxWidth().bringIntoViewRequester(remember(anchors, setting) { anchors.at(setting) }),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        content()
    }

/** A search field over the settings. What it finds takes their place until one is picked. */
@Composable
fun <T> Searchable(entries: List<SearchEntry<T>>, anchors: Anchors<T>, content: @Composable () -> Unit) {
    var query by rememberSaveable { mutableStateOf("") }
    val resources = LocalResources.current
    OutlinedTextField(
        query,
        { query = it },
        Modifier.fillMaxWidth(),
        label = { Text(stringResource(R.string.reposettings_search_label)) },
        singleLine = true,
        trailingIcon =
            if (query.isEmpty()) null
            else {
                {
                    val clear = stringResource(R.string.reposettings_search_clear)
                    TextButton({ query = "" }) { Text("✕", Modifier.semantics { contentDescription = clear }) }
                }
            },
    )
    if (query.isBlank()) {
        content()
        anchors.Follow()
        return
    }
    val found = remember(query, entries, resources) { entries.matching(query, resources::getString) }
    if (found.isEmpty()) StatusLine(stringResource(R.string.reposettings_search_empty), Palette.Muted)
    else Title(stringResource(R.string.reposettings_search_results))
    for (entry in found)
        Choice(stringResource(entry.name), stringResource(entry.section), selected = false) {
            query = ""
            anchors.target = entry.target
        }
}

/** "Saved: Plan gate Off" under a changed rule. */
fun savedNote(rule: RepoRule, before: JsonElement?): Words =
    words(R.string.automation_layers_saved_value, words(rule.label), valueWords(rule, before))
