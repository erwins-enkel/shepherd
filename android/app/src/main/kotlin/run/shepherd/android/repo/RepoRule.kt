package run.shepherd.android.repo

import androidx.annotation.StringRes
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import run.shepherd.android.R
import run.shepherd.android.api.models.PendingRepoConfig
import run.shepherd.android.api.models.RepoConfig
import run.shepherd.android.client.ShepherdJson
import run.shepherd.android.herd.Words
import run.shepherd.android.herd.joined
import run.shepherd.android.herd.words

enum class RuleSection(@StringRes val label: Int) {
    Review(R.string.reposettings_section_review),
    Agent(R.string.reposettings_section_agent),
    Merge(R.string.reposettings_section_merge),
    More(R.string.native_repo_more_rules),
    Leader(R.string.native_repo_leader),
}

/** The rules that `.shepherd/config.json` shares between machines, in the order they are shown. [key] is the contract's. */
enum class RepoRule(val key: String, @StringRes val label: Int, val section: RuleSection, @StringRes val description: Int? = null) {
    Critic("criticEnabled", R.string.native_settings_repo_criticenabled, RuleSection.Review),
    ClaudeReview(
        "claudeReviewSkipsCritic",
        R.string.automation_claudereview_name,
        RuleSection.Review,
        R.string.automation_claudereview_desc,
    ),
    AutoAddress("autoAddressEnabled", R.string.native_settings_repo_autoaddressenabled, RuleSection.Review),
    FeedbackMode(
        "reviewFeedbackMode",
        R.string.reposettings_review_feedback_name,
        RuleSection.Review,
        R.string.reposettings_review_feedback_desc,
    ),
    FeedbackResolve(
        "reviewFeedbackResolve",
        R.string.reposettings_review_resolve_name,
        RuleSection.Review,
        R.string.reposettings_review_resolve_desc,
    ),
    FeedbackBots("reviewFeedbackBots", R.string.reposettings_review_bots_name, RuleSection.Review),
    Autopilot("autopilotEnabled", R.string.native_settings_repo_autopilotenabled, RuleSection.Agent),
    PlanGate("planGateEnabled", R.string.native_settings_repo_plangateenabled, RuleSection.Agent),
    Model("defaultModel", R.string.automation_default_model_label, RuleSection.Agent),
    Effort("defaultEffort", R.string.automation_default_effort_label, RuleSection.Agent),
    AutoMerge("autoMergeEnabled", R.string.native_settings_repo_automergeenabled, RuleSection.Merge),
    Draft("draftMode", R.string.native_settings_repo_draftmode, RuleSection.Merge),
    Signoff("signoffAuthority", R.string.native_settings_repo_signoffauthority, RuleSection.Merge),
    StewardDefer(
        "claudeShipStewardDefer",
        R.string.automation_claude_ship_steward_defer_name,
        RuleSection.Merge,
        R.string.automation_claude_ship_steward_defer_desc,
    ),
    SmellLens("criticSmellLensEnabled", R.string.native_settings_repo_criticsmelllensenabled, RuleSection.More),
    BuildQueue("buildQueueEnabled", R.string.native_settings_repo_buildqueueenabled, RuleSection.More),
    ManualSteps("manualStepsIssueEnabled", R.string.native_settings_repo_manualstepsissueenabled, RuleSection.More),
    PreWarm("preWarmEpicLandingCi", R.string.native_settings_repo_prewarmepiclandingci, RuleSection.More),
    EpicStacks("epicStacksEnabled", R.string.native_settings_repo_epicstacksenabled, RuleSection.More),
    AutoLabel("autoLabel", R.string.native_settings_repo_autolabel, RuleSection.More),
    AutoDrain("autoDrainEnabled", R.string.native_settings_repo_autodrainenabled, RuleSection.Leader),
    AlongsideEpics(
        "labelDrainAlongsideEpics",
        R.string.automation_alongside_epics_name,
        RuleSection.Leader,
        R.string.automation_alongside_epics_desc,
    ),
    AllPrs("criticAllPrs", R.string.native_settings_repo_criticallprs, RuleSection.Leader);

    companion object {
        private val byKey = entries.associateBy { it.key }

        fun of(key: String): RepoRule? = byKey[key]
    }
}

/** [value] as the contract writes it, by field. Fields without a value are left out. */
internal inline fun <reified T> jsonFields(value: T): Map<String, JsonElement> =
    ShepherdJson.parseToJsonElement(ShepherdJson.encodeToString(value)).jsonObject.filterValues { it != JsonNull }

internal inline fun <reified T> fromFields(fields: Map<String, JsonElement>): T =
    ShepherdJson.decodeFromJsonElement(JsonObject(fields))

/** The rules among all the values of one machine. */
fun rulesOf(config: RepoConfig): Map<String, JsonElement> = jsonFields(config).filterKeys { RepoRule.of(it) != null }

/** How a rule's value reads. */
fun valueWords(rule: RepoRule?, value: JsonElement?): Words {
    if (value is JsonArray) return value.map { Words.Plain((it as? JsonPrimitive)?.contentOrNull ?: it.toString()) }.joined(", ")
    val primitive = value as? JsonPrimitive
    primitive?.booleanOrNull?.takeIf { !primitive.isString }?.let {
        return words(if (it) R.string.native_repo_on else R.string.native_repo_off)
    }
    val text = primitive?.contentOrNull ?: return Words.Plain("—")
    val label =
        when (rule) {
            RepoRule.FeedbackMode -> feedbackLabel(text)
            RepoRule.Signoff -> signoffLabel(text)
            RepoRule.Effort -> effortLabel(text)
            RepoRule.Model -> R.string.automation_default_model_inherit.takeIf { text == INHERIT }
            else -> null
        }
    return label?.let { words(it) } ?: Words.Plain(text)
}

fun feedbackLabel(mode: String): Int? =
    when (mode) {
        "off" -> R.string.reposettings_review_feedback_off
        "manual" -> R.string.reposettings_review_feedback_manual
        "autopilot" -> R.string.reposettings_review_feedback_autopilot
        "always" -> R.string.reposettings_review_feedback_always
        else -> null
    }

fun signoffLabel(authority: String): Int? =
    when (authority) {
        "human" -> R.string.signoff_authority_human
        "critic" -> R.string.signoff_authority_critic
        "either" -> R.string.signoff_authority_either
        else -> null
    }

fun effortLabel(effort: String): Int? =
    when (effort) {
        INHERIT -> R.string.automation_default_effort_inherit
        "default" -> R.string.effort_default
        "low" -> R.string.effort_label_low
        "medium" -> R.string.effort_label_medium
        "high" -> R.string.effort_label_high
        "xhigh" -> R.string.effort_label_xhigh
        "max" -> R.string.effort_label_max
        "ultra" -> R.string.effort_label_ultra
        else -> null
    }

/** What an open pull request would change about [keys]. */
fun proposed(pending: PendingRepoConfig?, keys: Set<String>): Map<String, JsonElement> =
    pending?.let { jsonFields(it.changes).filterKeys { key -> key in keys } }.orEmpty()

/** Where a value comes from (`sourceLabel` in `RepoSettingRow.svelte`). */
enum class SettingSource(@StringRes val label: Int) {
    ProjectFile(R.string.automation_layers_file),
    NotShared(R.string.automation_layers_not_shared),
    LocalOnly(R.string.native_repo_local_only),
    Machine(R.string.automation_layers_local_title),
    Unknown(R.string.automation_layers_unknown_source);

    companion object {
        /** For a setting that stands for several fields, the project file has to have them all. */
        fun of(config: RepoConfig, vararg keys: String): SettingSource {
            val sources = keys.map { config.fieldSources[it] }
            return when {
                sources.isEmpty() || sources.any { it != "repo" && it != "rechner" } -> Unknown
                sources.all { it == "repo" } -> ProjectFile
                keys.any { RepoRule.of(it) == null } -> Machine
                config.localOnly -> LocalOnly
                else -> NotShared
            }
        }
    }
}
