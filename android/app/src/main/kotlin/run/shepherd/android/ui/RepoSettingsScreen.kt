package run.shepherd.android.ui

import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.res.stringResource
import run.shepherd.android.R
import run.shepherd.android.api.models.AgentProvider
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.api.models.RepoConfigPatch
import run.shepherd.android.herd.HerdPartition
import run.shepherd.android.repo.AutonomyLevel
import run.shepherd.android.repo.AutonomyStep
import run.shepherd.android.repo.INHERIT
import run.shepherd.android.repo.MergeMode
import run.shepherd.android.repo.RepoRule
import run.shepherd.android.repo.RepoSetting
import run.shepherd.android.repo.RepoSettings
import run.shepherd.android.repo.RepoSettingsForm
import run.shepherd.android.repo.ReviewRules
import run.shepherd.android.repo.SettingSource
import run.shepherd.android.repo.feedbackLabel
import run.shepherd.android.repo.localOnly
import run.shepherd.android.repo.proposed
import run.shepherd.android.server.ServerConnection

/** The CLI of tasks that don't name one. Null until the server's settings are known. */
@Composable
fun globalProvider(connection: ServerConnection): AgentProvider? {
    LaunchedEffect(connection) { connection.newTask.loadSettings() }
    return connection.newTask.settings.value?.defaultAgentProvider?.takeIf { it != AgentProvider.unknown_default_open_api }
}

/** "With review · Claude Code · You merge" */
@Composable
fun configSummary(config: RepoConfig, global: AgentProvider?): String =
    listOfNotNull(
            stringResource(RepoSettingsForm.autonomyLevel(config)?.label ?: R.string.reposettings_autonomy_custom),
            RepoSettingsForm.effectiveProvider(config, global)?.let { stringResource(providerLabel(it)) },
            stringResource(RepoSettingsForm.effectiveMergeMode(config).label),
        )
        .joinToString(" · ")

/** One repository on one server. Every change is saved at once. */
@Composable
fun RepoSettingsScreen(connection: ServerConnection, path: String, onBack: () -> Unit, onRules: (RepoPlace) -> Unit) {
    val settings = connection.repos.settings(path)
    val repos = connection.repos.list
    LaunchedEffect(repos) { if (repos.value == null) repos.load() }
    // Here, because a search takes the secrets off the screen without leaving it.
    val secrets = connection.repos.secrets(path)
    LaunchedEffect(secrets) { secrets.load() }
    OnLeave(secrets, secrets::leave)
    val global = globalProvider(connection)
    val anchors = remember { Anchors<RepoSetting>() }
    Page(stringResource(R.string.reposettings_title)) {
        TextButton(onBack) { Text(stringResource(R.string.settings_back_aria)) }
        Title(path, mono = true)
        Line(connection.profile.name, Palette.Muted)
        Loaded(settings) { config ->
            Line(configSummary(config, global), Palette.Muted)
            SaveProblemView(settings)
            PendingView(config.pendingRepoConfig)
            val name = HerdPartition.repoName(path)
            val slug = repos.value?.firstOrNull { it.path == path }?.remoteSlug?.ifEmpty { null }?.lowercase()
            val server = connection.profile.id
            if (repos.value != null)
                WideButton(stringResource(R.string.native_repo_open_settings, slug ?: name)) {
                    onRules(if (slug != null) RepoPlace.Rules(server, slug) else RepoPlace.Local(server, path))
                }
            Searchable(RepoSetting.search.filter { offered(it.target, config) }, anchors) {
                Autonomy(settings, config, anchors)
                Title(stringResource(R.string.reposettings_section_agent))
                Anchored(anchors, RepoSetting.Provider) {
                    PickRow(
                        RowInfo(stringResource(R.string.automation_coding_cli_label), SettingSource.of(config, "agentProvider")),
                        listOf(
                            INHERIT to stringResource(R.string.automation_coding_cli_inherit),
                            "claude" to stringResource(R.string.agent_provider_claude),
                            "codex" to stringResource(R.string.agent_provider_codex),
                        ),
                        config.agentProvider ?: INHERIT,
                        settings.editable,
                    ) {
                        settings.save(RepoConfigPatch(agentProvider = it))
                    }
                }
                Anchored(anchors, RepoSetting.Secrets) {
                    RepoSecretsView(secrets, RepoSettingsForm.effectiveSandbox(config) == "autonomous")
                }
                Review(settings, config, anchors)
                Merge(settings, config, anchors)
            }
        }
    }
}

/** An older server doesn't know all of them. */
private fun offered(setting: RepoSetting, config: RepoConfig): Boolean =
    when (setting) {
        RepoSetting.ClaudeReview -> ReviewRules.claudeReviewSupported(config)
        RepoSetting.FeedbackMode -> config.reviewFeedbackMode != null
        RepoSetting.FeedbackResolve -> config.reviewFeedbackResolve != null
        RepoSetting.FeedbackBots -> config.reviewFeedbackBots != null
        else -> true
    }

@Composable
private fun info(config: RepoConfig, rule: RepoRule, lock: Int? = null) =
    RowInfo(
        stringResource(rule.label),
        SettingSource.of(config, rule.key),
        rule.description?.let { stringResource(it) },
        lock?.let { stringResource(it) },
        proposed = proposed(config.pendingRepoConfig, setOf(rule.key)),
    )

@Composable
private fun Autonomy(settings: RepoSettings, config: RepoConfig, anchors: Anchors<RepoSetting>) {
    val level = RepoSettingsForm.autonomyLevel(config)
    val rules = listOf(RepoRule.Critic, RepoRule.AutoAddress, RepoRule.Autopilot, RepoRule.AutoDrain, RepoRule.AutoMerge, RepoRule.Draft)
    val keys = rules.map { it.key }
    Anchored(anchors, RepoSetting.Autonomy) {
        Title(stringResource(R.string.reposettings_section_autonomy))
        val locked = config.localOnly
        PickRow(
            RowInfo(
                stringResource(R.string.reposettings_autonomy_name),
                SettingSource.of(config, *keys.toTypedArray()),
                stringResource(R.string.reposettings_autonomy_desc),
                proposed = proposed(config.pendingRepoConfig, keys.toSet()),
            ),
            AutonomyLevel.entries.map { it.name to stringResource(it.label) },
            level?.name,
            settings.editable,
            closed = if (locked) AutonomyLevel.entries.filter { it.needsForge }.map { it.name }.toSet() else emptySet(),
        ) {
            settings.select(AutonomyLevel.valueOf(it))
        }
        for (each in AutonomyLevel.entries) {
            val color = if (each == level) Palette.Ink else Palette.Muted
            Line("${stringResource(each.label)}: ${stringResource(each.explanation)}", color, small = true)
            if (each.needsForge && locked) Line(stringResource(R.string.automation_lightweight_unavailable), Palette.Amber, small = true)
        }
        if (level == null) Line(stringResource(R.string.reposettings_autonomy_custom_note), Palette.Muted, small = true)
        if (RepoSettingsForm.haltsAtSandbox(config))
            Line(stringResource(R.string.reposettings_autonomy_sandbox_halt), Palette.Amber, small = true)
    }
    Anchored(anchors, RepoSetting.Chain) {
        Title(stringResource(R.string.reposettings_chain_name))
        for (step in AutonomyStep.entries) {
            val who = if (RepoSettingsForm.shepherdHandles(step, config)) R.string.reposettings_chain_shepherd else R.string.guardtl_marker_you
            Detail(stringResource(step.label), stringResource(who))
        }
    }
}

@Composable
private fun Review(settings: RepoSettings, config: RepoConfig, anchors: Anchors<RepoSetting>) {
    Title(stringResource(R.string.reposettings_section_review))
    val open = settings.editable
    val noForge = R.string.automation_lightweight_unavailable.takeIf { config.localOnly }
    if (ReviewRules.claudeReviewSupported(config))
        Anchored(anchors, RepoSetting.ClaudeReview) {
            SwitchRow(info(config, RepoRule.ClaudeReview, ReviewRules.claudeReviewLock(config)), ReviewRules.claudeReviewOn(config), open) {
                settings.save(RepoConfigPatch(claudeReviewSkipsCritic = it))
            }
            ClaudeReviewExplanation()
        }
    val mode = config.reviewFeedbackMode
    if (mode != null)
        Anchored(anchors, RepoSetting.FeedbackMode) {
            PickRow(info(config, RepoRule.FeedbackMode, noForge), feedbackOptions(), mode, open) {
                settings.save(RepoConfigPatch(reviewFeedbackMode = it))
            }
        }
    val needsFeedback = noForge ?: R.string.reposettings_review_resolve_needs_feedback.takeIf { mode == "off" }
    config.reviewFeedbackResolve?.let { on ->
        Anchored(anchors, RepoSetting.FeedbackResolve) {
            ResolveRow(info(config, RepoRule.FeedbackResolve, needsFeedback), on, open) {
                settings.save(RepoConfigPatch(reviewFeedbackResolve = it))
            }
        }
    }
    config.reviewFeedbackBots?.let { bots ->
        Anchored(anchors, RepoSetting.FeedbackBots) {
            BotsRow(info(config, RepoRule.FeedbackBots, needsFeedback), bots, open) {
                settings.save(RepoConfigPatch(reviewFeedbackBots = it))
            }
        }
    }
}

@Composable
fun feedbackOptions(): List<Pair<String, String>> =
    ReviewRules.feedbackModes.map { mode -> mode to (feedbackLabel(mode)?.let { stringResource(it) } ?: mode) }

@Composable
fun ClaudeReviewExplanation() {
    var open by rememberSaveable { mutableStateOf(false) }
    TextButton({ open = true }) { Text(stringResource(R.string.native_ios_claudereview_explain)) }
    if (open)
        Explanation(
            stringResource(R.string.automation_claudereview_name),
            listOf(stringResource(R.string.native_ios_claudereview_tip_summary)) +
                ReviewRules.claudeReviewSections.map { (label, text) -> "${stringResource(label)}: ${stringResource(text)}" },
            confirm = null,
        ) {
            open = false
        }
}

@Composable
private fun Merge(settings: RepoSettings, config: RepoConfig, anchors: Anchors<RepoSetting>) {
    Title(stringResource(R.string.reposettings_section_merge))
    val keys = arrayOf(RepoRule.AutoMerge.key, RepoRule.Draft.key)
    Anchored(anchors, RepoSetting.Merge) {
        PickRow(
            RowInfo(
                stringResource(R.string.reposettings_merge_mode_name),
                SettingSource.of(config, *keys),
                proposed = proposed(config.pendingRepoConfig, keys.toSet()),
            ),
            MergeMode.entries.map { it.name to stringResource(it.label) },
            RepoSettingsForm.effectiveMergeMode(config).name,
            settings.editable,
            closed = setOfNotNull(MergeMode.Draft.name.takeIf { config.localOnly }),
        ) {
            settings.save(ReviewRules.mergePatch(MergeMode.valueOf(it), config))
        }
        if (config.localOnly)
            Line(
                "${stringResource(MergeMode.Draft.label)}: ${stringResource(R.string.automation_lightweight_unavailable)}",
                Palette.Amber,
                small = true,
            )
    }
    Anchored(anchors, RepoSetting.StewardDefer) {
        val lock = R.string.automation_lightweight_unavailable.takeIf { config.localOnly }
        SwitchRow(info(config, RepoRule.StewardDefer, lock), config.claudeShipStewardDefer && !config.localOnly, settings.editable) {
            settings.save(RepoConfigPatch(claudeShipStewardDefer = it))
        }
    }
    if (RepoSettingsForm.unchecked(config)) {
        Line(stringResource(R.string.automation_no_pr_ci_title), Palette.Amber)
        Line(stringResource(R.string.automation_no_pr_ci_body), Palette.Muted, small = true)
    }
}
