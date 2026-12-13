import Foundation
import ShepherdAppCore

/// Search over the repo settings this form actually offers (web: `repo-settings/search.ts`).
/// Matches the setting's name, description and section label in the current locale.
enum IOSRepoSettingsSearch {
    enum Target: String, CaseIterable, Hashable { case autonomy, chain, agentProvider, agentSecrets, mergeMode, stewardDefer, reviewFeedbackMode, reviewFeedbackBots, reviewFeedbackResolve, claudeReviewSkipsCritic }

    struct Entry: Equatable, Identifiable {
        let target: Target
        let name: String
        let description: String
        let section: String
        var id: Target { target }
    }

    static var entries: [Entry] {
        [Entry(target: .autonomy, name: L.t("reposettings_autonomy_name"),
               description: L.t("reposettings_autonomy_desc"), section: L.t("reposettings_section_autonomy")),
         Entry(target: .chain, name: L.t("reposettings_chain_name"),
               description: L.t("reposettings_chain_desc"), section: L.t("reposettings_section_autonomy")),
         Entry(target: .agentProvider, name: L.t("automation_coding_cli_label"),
               description: "", section: L.t("reposettings_section_agent")),
         Entry(target: .agentSecrets, name: L.t("automation_secrets_name"),
               description: L.t("automation_secrets_desc"), section: L.t("reposettings_section_agent")),
         Entry(target: .mergeMode, name: L.t("reposettings_merge_mode_name"),
               description: "", section: L.t("reposettings_section_merge")),
         Entry(target: .stewardDefer, name: L.t("automation_claude_ship_steward_defer_name"),
               description: L.t("automation_claude_ship_steward_defer_desc"), section: L.t("reposettings_section_merge")),
         Entry(target: .claudeReviewSkipsCritic, name: L.t("automation_claudereview_name"),
               description: L.t("automation_claudereview_desc"), section: L.t("reposettings_section_review")),
         Entry(target: .reviewFeedbackMode, name: L.t("reposettings_review_feedback_name"),
               description: L.t("reposettings_review_feedback_desc"), section: L.t("reposettings_section_review")),
         Entry(target: .reviewFeedbackBots, name: L.t("reposettings_review_bots_name"),
               description: L.t("reposettings_review_bots_default"), section: L.t("reposettings_section_review")),
         Entry(target: .reviewFeedbackResolve, name: L.t("reposettings_review_resolve_name"),
               description: L.t("reposettings_review_resolve_desc"), section: L.t("reposettings_section_review"))]
    }

    static func matches(_ query: String) -> [Entry] {
        let query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !query.isEmpty else { return [] }
        return entries.filter { entry in
            [entry.name, entry.description, entry.section].contains { $0.localizedCaseInsensitiveContains(query) }
        }
    }
}
