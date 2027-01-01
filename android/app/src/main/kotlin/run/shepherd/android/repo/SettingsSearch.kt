package run.shepherd.android.repo

import androidx.annotation.StringRes
import run.shepherd.android.R

/** A setting that can be searched for. */
data class SearchEntry<T>(
    val target: T,
    @StringRes val name: Int,
    @StringRes val description: Int?,
    @StringRes val section: Int,
)

/** Those whose name, description or section has [query] in it. [text] looks one up in the app's language. */
fun <T> List<SearchEntry<T>>.matching(query: String, text: (Int) -> String): List<SearchEntry<T>> {
    val wanted = query.trim()
    if (wanted.isEmpty()) return emptyList()
    return filter { entry -> listOfNotNull(entry.name, entry.description, entry.section).any { text(it).contains(wanted, ignoreCase = true) } }
}

/** What the settings of one repository on one server offer (`IOSRepoSettingsSearch.swift`). */
enum class RepoSetting {
    Autonomy, Chain, Provider, Secrets, ClaudeReview, FeedbackMode, FeedbackResolve, FeedbackBots, Merge, StewardDefer;

    companion object {
        val search: List<SearchEntry<RepoSetting>> = entries.map(::entry)

        private fun entry(setting: RepoSetting): SearchEntry<RepoSetting> {
            fun of(name: Int, description: Int?, section: Int) = SearchEntry(setting, name, description, section)
            fun of(rule: RepoRule) = of(rule.label, rule.description, rule.section.label)
            return when (setting) {
                Autonomy ->
                    of(R.string.reposettings_autonomy_name, R.string.reposettings_autonomy_desc, R.string.reposettings_section_autonomy)
                Chain -> of(R.string.reposettings_chain_name, R.string.reposettings_chain_desc, R.string.reposettings_section_autonomy)
                Provider -> of(R.string.automation_coding_cli_label, null, R.string.reposettings_section_agent)
                Secrets -> of(R.string.automation_secrets_name, R.string.automation_secrets_desc, R.string.reposettings_section_agent)
                ClaudeReview -> of(RepoRule.ClaudeReview)
                FeedbackMode -> of(RepoRule.FeedbackMode)
                FeedbackResolve -> of(RepoRule.FeedbackResolve)
                FeedbackBots -> of(RepoRule.FeedbackBots).copy(description = R.string.reposettings_review_bots_default)
                Merge -> of(R.string.reposettings_merge_mode_name, null, R.string.reposettings_section_merge)
                StewardDefer -> of(RepoRule.StewardDefer)
            }
        }
    }
}

/** What each machine keeps for itself. */
enum class MachineSetting(val key: String, @StringRes val label: Int, @StringRes val description: Int? = null) {
    MaxAuto("maxAuto", R.string.native_settings_repo_maxauto),
    UsageCeiling("usageCeilingPct", R.string.native_settings_repo_usageceilingpct),
    Sandbox("sandboxProfile", R.string.automation_sandbox_profile_label),
    ClaimRelease("epicClaimAutoRelease", R.string.automation_epic_claim_release_name, R.string.automation_epic_claim_release_desc),
    SharedBrowser("sharedBrowserEnabled", R.string.native_settings_repo_sharedbrowserenabled),
    Hidden("hidden", R.string.native_settings_repo_hidden),
    PreviewMode("previewOpenMode", R.string.automation_preview_open_mode_label),
}

/** A place on the screen with the rules of a project. */
sealed interface ProjectSetting {
    data class Rule(val rule: RepoRule) : ProjectSetting

    data class Machine(val setting: MachineSetting) : ProjectSetting

    data object Roles : ProjectSetting

    companion object {
        val search: List<SearchEntry<ProjectSetting>> =
            RepoRule.entries.map { SearchEntry<ProjectSetting>(Rule(it), it.label, it.description, it.section.label) } +
                SearchEntry<ProjectSetting>(Roles, R.string.native_repo_roles, R.string.native_repo_roles_footer, R.string.native_repo_every_machine) +
                MachineSetting.entries.map {
                    SearchEntry<ProjectSetting>(Machine(it), it.label, it.description, R.string.native_repo_this_machine)
                }
    }
}
