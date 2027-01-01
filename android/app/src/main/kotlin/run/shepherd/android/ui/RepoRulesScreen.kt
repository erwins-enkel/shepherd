package run.shepherd.android.ui

import android.text.format.DateUtils
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import run.shepherd.android.R
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigMachine
import run.shepherd.android.api.models.RepoConfigProject
import run.shepherd.android.api.models.RepoMachinePatch
import run.shepherd.android.repo.INHERIT
import run.shepherd.android.repo.MachineSetting
import run.shepherd.android.repo.ProjectSetting
import run.shepherd.android.repo.RepoProject
import run.shepherd.android.repo.RepoProjectDraft
import run.shepherd.android.repo.RepoRule
import run.shepherd.android.repo.RepoSettingsForm
import run.shepherd.android.repo.ReviewRules
import run.shepherd.android.repo.RuleSection
import run.shepherd.android.repo.SettingSource
import run.shepherd.android.repo.effortLabel
import run.shepherd.android.repo.localOnly
import run.shepherd.android.repo.proposed
import run.shepherd.android.repo.signoffLabel
import run.shepherd.android.server.ServerConnection

/** The rules of a project on all its machines, and what each machine keeps for itself. */
@Composable
fun RepoRulesScreen(connection: ServerConnection, slug: String, onBack: () -> Unit) {
    val project = connection.repos.project(slug)
    val anchors = remember { Anchors<ProjectSetting>() }
    var confirming by rememberSaveable { mutableStateOf(false) }
    Page(slug, bar = { RulesBar(project) { confirming = true } }) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        Line(connection.profile.name, Palette.Muted)
        Loaded(project) { value ->
            PendingView(project.pending)
            val entries =
                ProjectSetting.search.filter { entry ->
                    when (val target = entry.target) {
                        is ProjectSetting.Rule -> !project.localOnly && project.draft?.get(target.rule) != null
                        ProjectSetting.Roles -> !project.localOnly && project.writer != null
                        is ProjectSetting.Machine -> project.machine?.config != null
                    }
                }
            Searchable(entries, anchors) {
                Machines(project, value)
                if (!project.localOnly) Shared(connection, project, value, anchors)
                ThisMachine(project, value, anchors)
            }
            TextButton(project::load, enabled = !project.busy) { Text(stringResource(R.string.native_repo_reload)) }
        }
    }
    if (confirming) RulesConfirmation(project) { confirming = false }
    if (project.merge != null) MergeSheet(project)
    if (project.nextLeader != null) LeaderSheet(project)
}

/** What the server keeps for a repository that belongs to no project. */
@Composable
fun LocalRepoScreen(connection: ServerConnection, path: String, onBack: () -> Unit) {
    val settings = connection.repos.settings(path)
    Page(stringResource(R.string.reposettings_title)) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        Title(path, mono = true)
        Line(connection.profile.name, Palette.Muted)
        Title(stringResource(R.string.native_repo_local_only))
        Loaded(settings) { config ->
            SaveProblemView(settings)
            MachineFields(config, settings.editable, remember { Anchors() }, settings::saveMachine)
        }
    }
}

@Composable
fun reachability(project: RepoProject, machine: RepoConfigMachine): String {
    if (machine.reachable) return stringResource(R.string.native_repo_online)
    val since = project.offlineSince[machine.instanceId] ?: return stringResource(R.string.native_repo_offline)
    val time = DateUtils.formatDateTime(LocalContext.current, since, DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_SHOW_DATE)
    return stringResource(R.string.native_repo_offline_observed, time)
}

@Composable
private fun Machines(project: RepoProject, value: RepoConfigProject) {
    Title(stringResource(R.string.native_repo_machines))
    for (machine in value.machines)
        Card {
            Line(machine.name)
            Line(reachability(project, machine), if (machine.reachable) Palette.Muted else Palette.Amber, small = true)
            if (value.leitrechner?.instanceId == machine.instanceId) Line(stringResource(R.string.native_repo_leader), small = true)
            val config = machine.config
            val status =
                if (config == null) stringResource(R.string.native_repo_status_unavailable)
                else config.repoConfigCommit?.take(COMMIT_SHOWN) ?: stringResource(R.string.native_repo_not_shared)
            Line(status, Palette.Muted, small = true)
        }
}

internal const val COMMIT_SHOWN = 12

@Composable
private fun Shared(connection: ServerConnection, project: RepoProject, value: RepoConfigProject, anchors: Anchors<ProjectSetting>) {
    val writer = project.writer
    if (writer == null) StatusLine(stringResource(R.string.native_repo_no_writer), Palette.Amber)
    if (project.hasDifferences) {
        Line(stringResource(R.string.native_repo_merge_hint))
        WideButton(stringResource(R.string.native_repo_merge), enabled = project.rulesEditable, onClick = project::beginMerge)
    }
    val draft = project.draft
    if (draft != null) {
        Title(stringResource(R.string.native_repo_every_machine))
        for (section in RuleSection.entries - RuleSection.Leader) Rules(section, project, draft, value, anchors)
    }
    if (writer != null)
        Anchored(anchors, ProjectSetting.Roles) { RepoRolesView(connection.repos.roles(project.slug, writer.instanceId)) }
    Title(stringResource(RuleSection.Leader.label))
    Line(value.leitrechner?.let { it.name ?: it.instanceId } ?: stringResource(R.string.native_repo_no_leader))
    if (value.leitrechner?.reachable == false) StatusLine(stringResource(R.string.native_repo_jobs_paused), Palette.Amber)
    WideButton(stringResource(R.string.native_repo_switch_leader), enabled = project.rulesEditable, onClick = project::beginLeader)
    if (draft != null) Rules(RuleSection.Leader, project, draft, value, anchors)
}

@Composable
private fun Rules(
    section: RuleSection,
    project: RepoProject,
    draft: RepoProjectDraft,
    value: RepoConfigProject,
    anchors: Anchors<ProjectSetting>,
) {
    // The rules are those of this machine.
    val source = value.machines.firstOrNull { it.instanceId == value.referenceInstanceId }?.config ?: project.writer?.config
    if (section != RuleSection.Leader) Line(stringResource(section.label), Palette.Amber)
    // A rule the server didn't send is one it doesn't know.
    for (rule in RepoRule.entries.filter { it.section == section && draft[it] != null })
        Anchored(anchors, ProjectSetting.Rule(rule)) {
            val info =
                RowInfo(
                    stringResource(rule.label),
                    source?.let { SettingSource.of(it, rule.key) } ?: SettingSource.Unknown,
                    rule.description?.let { stringResource(it) },
                    lock(rule, draft)?.let { stringResource(it) },
                    draft.changeOf(rule)?.let { text(savedNote(rule, it.before)) },
                    proposed(project.pending, setOf(rule.key)),
                )
            Rule(rule, info, project, draft)
            if (rule == RepoRule.ClaudeReview) ClaudeReviewExplanation()
            if (rule == RepoRule.AlongsideEpics) AlongsideEpicsExplanation()
            if (rule == RepoRule.Effort) Inherited(value)
        }
}

private fun lock(rule: RepoRule, draft: RepoProjectDraft): Int? {
    val feedbackOff = draft.text(RepoRule.FeedbackMode) == "off"
    return when (rule) {
        RepoRule.ClaudeReview ->
            ReviewRules.claudeReviewLock(draft.on(RepoRule.Critic), draft.on(RepoRule.Draft), draft.text(RepoRule.Signoff).orEmpty())
        RepoRule.FeedbackResolve, RepoRule.FeedbackBots ->
            R.string.reposettings_review_resolve_needs_feedback.takeIf { feedbackOff }
        else -> null
    }
}

@Composable
private fun Rule(rule: RepoRule, info: RowInfo, project: RepoProject, draft: RepoProjectDraft) {
    val open = project.rulesEditable
    val text = draft.text(rule)
    fun edit(value: String) = project.edit(rule, JsonPrimitive(value))
    when (rule) {
        RepoRule.FeedbackMode -> PickRow(info, feedbackOptions(), text, open, onPick = ::edit)
        RepoRule.Effort ->
            PickRow(info, RepoSettingsForm.efforts.map { it to (effortLabel(it)?.let { id -> stringResource(id) } ?: it) }, text, open, onPick = ::edit)
        RepoRule.Signoff -> {
            val options = listOf("human", "critic", "either").map { it to (signoffLabel(it)?.let { id -> stringResource(id) } ?: it) }
            PickRow(info, options, text, open, closed = setOfNotNull("critic".takeIf { draft.criticReplaced }), onPick = ::edit)
            if (draft.criticReplaced) Line(stringResource(R.string.automation_claudereview_needs_signoff), Palette.Muted, small = true)
        }
        RepoRule.Model, RepoRule.AutoLabel -> TextRow(info, text.orEmpty(), open, ::edit)
        RepoRule.FeedbackBots -> {
            val bots = (draft[rule] as? JsonArray).orEmpty().mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
            BotsRow(info, bots, open) { project.edit(rule, JsonArray(it.map(::JsonPrimitive))) }
        }
        RepoRule.FeedbackResolve -> ResolveRow(info, draft.on(rule), open) { project.edit(rule, JsonPrimitive(it)) }
        RepoRule.ClaudeReview -> SwitchRow(info, draft.criticReplaced, open) { project.edit(rule, JsonPrimitive(it)) }
        else -> SwitchRow(info, draft.on(rule), open) { project.edit(rule, JsonPrimitive(it)) }
    }
}

@Composable
private fun AlongsideEpicsExplanation() {
    var open by rememberSaveable { mutableStateOf(false) }
    TextButton({ open = true }) { Text(stringResource(R.string.integrated_epics_how)) }
    if (!open) return
    val sections =
        listOf(
            R.string.automation_alongside_epics_detail_order_title to R.string.automation_alongside_epics_detail_order,
            R.string.automation_alongside_epics_detail_paused_title to R.string.automation_alongside_epics_detail_paused,
            R.string.automation_alongside_epics_detail_off_title to R.string.automation_alongside_epics_detail_off,
        )
    Explanation(
        stringResource(R.string.automation_alongside_epics_name),
        listOf(stringResource(R.string.automation_alongside_epics_detail_intro)) +
            sections.map { (title, text) -> "${stringResource(title)}: ${stringResource(text)}" },
        confirm = null,
    ) {
        open = false
    }
}

/** What "inherit" means on each machine. */
@Composable
private fun Inherited(value: RepoConfigProject) {
    for (machine in value.machines) {
        val defaults = machine.config?.inheritedRunDefaults ?: continue
        val effort = defaults.effort?.let { effort -> effortLabel(effort)?.let { stringResource(it) } ?: effort } ?: "—"
        Line(stringResource(R.string.native_repo_inherited, machine.name, defaults.model ?: "—", effort), Palette.Muted, small = true)
    }
}

@Composable
private fun ThisMachine(project: RepoProject, value: RepoConfigProject, anchors: Anchors<ProjectSetting>) {
    Title(stringResource(R.string.native_repo_this_machine))
    val machine = project.machine
    PickRow(
        RowInfo(stringResource(R.string.native_repo_machine)),
        value.machines.map { it.instanceId to it.name },
        machine?.instanceId,
        enabled = true,
        onPick = project::pickMachine,
    )
    val config = machine?.config
    if (config == null) Line(stringResource(R.string.native_repo_machine_unavailable), Palette.Amber)
    else MachineFields(config, project.editable && machine.reachable, anchors, project::saveMachine)
    Line(stringResource(R.string.native_repo_machine_footer), Palette.Muted, small = true)
}

@Composable
private fun MachineFields(config: RepoConfig, enabled: Boolean, anchors: Anchors<ProjectSetting>, onSave: (RepoMachinePatch) -> Unit) {
    for (setting in MachineSetting.entries)
        Anchored(anchors, ProjectSetting.Machine(setting)) {
            val needsForge = setting == MachineSetting.ClaimRelease && config.localOnly
            val info =
                RowInfo(
                    stringResource(setting.label),
                    SettingSource.of(config, setting.key),
                    setting.description?.let { stringResource(it) },
                    if (needsForge) stringResource(R.string.automation_lightweight_unavailable) else null,
                )
            MachineField(setting, info, config, enabled, onSave)
        }
}

@Composable
private fun MachineField(setting: MachineSetting, info: RowInfo, config: RepoConfig, enabled: Boolean, onSave: (RepoMachinePatch) -> Unit) {
    when (setting) {
        MachineSetting.MaxAuto -> {
            fun to(value: Long) = { onSave(RepoMachinePatch(maxAuto = value)) }.takeIf { value in 1..MAX_AUTO }
            StepRow(info, config.maxAuto.toString(), enabled, to(config.maxAuto - 1), to(config.maxAuto + 1))
        }
        MachineSetting.UsageCeiling -> {
            val now = config.usageCeilingPct
            fun to(value: Double) = { onSave(RepoMachinePatch(usageCeilingPct = value)) }.takeIf { value != now }
            StepRow(
                info,
                "${now.toInt()} %",
                enabled,
                to((now - CEILING_STEP).coerceAtLeast(0.0)),
                to((now + CEILING_STEP).coerceAtMost(100.0)),
            )
        }
        MachineSetting.Sandbox -> {
            val inherited = stringResource(R.string.native_repo_inherit_sandbox, config.sandboxDefaultProfile?.value ?: "—")
            val options = RepoSettingsForm.sandboxes.map { it to if (it == INHERIT) inherited else it }
            PickRow(info, options, RepoSettingsForm.shownSandbox(config), enabled) { onSave(RepoMachinePatch(sandboxProfile = it)) }
        }
        MachineSetting.ClaimRelease ->
            SwitchRow(info, config.epicClaimAutoRelease && !config.localOnly, enabled) { onSave(RepoMachinePatch(epicClaimAutoRelease = it)) }
        MachineSetting.SharedBrowser -> SwitchRow(info, config.sharedBrowserEnabled, enabled) { onSave(RepoMachinePatch(sharedBrowserEnabled = it)) }
        MachineSetting.Hidden -> SwitchRow(info, config.hidden, enabled) { onSave(RepoMachinePatch(hidden = it)) }
        MachineSetting.PreviewMode ->
            PickRow(
                info,
                listOf(
                    "ask" to stringResource(R.string.preview_open_mode_ask),
                    "inline" to stringResource(R.string.preview_open_mode_inline),
                    "tab" to stringResource(R.string.preview_open_mode_tab),
                ),
                config.previewOpenMode,
                enabled,
            ) {
                onSave(RepoMachinePatch(previewOpenMode = it))
            }
    }
}

private const val MAX_AUTO = 20
private const val CEILING_STEP = 5.0

/** Keeps changed rules, the way to save them and what became of the last save in view. */
@Composable
private fun RulesBar(project: RepoProject, onReview: () -> Unit) {
    val changes = project.draft?.changes?.size ?: 0
    val receipt = project.receipt
    if (changes == 0 && receipt == null && project.saveProblem == null) return
    Column(Modifier.fillMaxWidth().background(Palette.Panel)) {
        HorizontalDivider(color = if (changes > 0) Palette.Amber else Palette.Line)
        Column(Modifier.padding(horizontal = 20.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            SaveProblemView(project)
            if (receipt != null) {
                val pending = receipt.pendingRepoConfig
                if (pending == null)
                    StatusLine(stringResource(R.string.automation_layers_saved, receipt.repoConfigCommit.orEmpty().take(COMMIT_SHOWN)), Palette.Green)
                else {
                    StatusLine(stringResource(R.string.automation_layers_saved_pr), Palette.Amber)
                    PendingLink(pending.number, pending.url)
                }
                for (machine in receipt.notifications.filter { !it.ok })
                    Line(stringResource(R.string.native_repo_adopt_later, machine.name), Palette.Muted, small = true)
                TextButton(project::dismissReceipt) { Text(stringResource(R.string.automation_layers_dismiss)) }
            }
            if (changes > 0) {
                StatusLine(stringResource(R.string.automation_layers_pending_count, changes.toString()), Palette.Amber)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    TextButton(onReview, enabled = project.rulesEditable) { Text(stringResource(R.string.automation_layers_review)) }
                    TextButton(project::discard, enabled = !project.busy) {
                        Text(stringResource(R.string.automation_layers_discard), color = Palette.Red)
                    }
                }
            }
        }
    }
}
