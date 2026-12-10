import Foundation
import ShepherdAppCore
import ShepherdKit

/// Claude Code Review replaces the Critic (#4147, iOS #4188): the per-repo switch, why it is
/// locked, its explanation and the merge-train wait it causes. A server that predates the switch
/// omits the field, so nothing shows there.
/// DRIFT: mirrors `ui/src/lib/components/repo-settings/ReviewSection.svelte`, the Draft sign-off
/// wedge in `RepoConfigStore.setMergeMode` and the two codes in `viewport/AutoMergeBanner.svelte`.
enum IOSClaudeReviewSettings {
    static func supported(_ config: RepoConfig) -> Bool { config.claudeReviewSkipsCritic != nil }

    /// Effective state: the stored opt-in only counts while the Critic is on in a forge repo.
    static func isOn(_ config: RepoConfig) -> Bool {
        config.claudeReviewSkipsCritic == true && config.criticEnabled && !RepoSettingsForm.isLightweight(config)
    }

    /// Why the switch cannot be changed, or nil when it can.
    static func lockReason(_ config: RepoConfig) -> String? {
        if RepoSettingsForm.isLightweight(config) { return L.t("automation_lightweight_unavailable") }
        if !config.criticEnabled { return L.t("automation_claudereview_needs_critic") }
        if config.draftMode && config.signoffAuthority == "critic" { return L.t("automation_claudereview_needs_signoff") }
        return nil
    }

    /// Draft with a Critic-only sign-off would never promote while Claude Code Review replaces the
    /// Critic, and the server refuses that pair, so switching to Draft moves the sign-off to Human.
    static func mergePatch(_ mode: RepoSettingsForm.MergeMode, config: RepoConfig) -> RepoConfigPatch {
        var patch = RepoSettingsForm.mergePatch(mode)
        if mode == .draft && config.criticEnabled && config.claudeReviewSkipsCritic == true
            && config.signoffAuthority == "critic" {
            patch.signoffAuthority = "human"
        }
        return patch
    }

    static func explanation() -> RemoteExplanation { ClaudeReviewCopy.explanation() }

    struct MergeWait: Equatable {
        let text: String
        let failed: Bool
    }

    /// Full auto-merge holding this PR for the Claude Code Review check, as the merge train reports
    /// it; nil for every other gate. No Critic verdict is expected meanwhile, so none is an error.
    static func mergeWait(_ automation: [Components.Schemas.AutoMergeStatus], session: Session) -> MergeWait? {
        let code = automation.first { $0.repoPath == session.repoPath }?.waiting?
            .first { $0.sessionId == session.id }?.code.value1
        let lead = L.t("automergebanner_tip_title")
        switch code {
        case .codeReviewPending:
            return MergeWait(text: "\(lead) — \(L.t("automergebanner_code_review_pending"))", failed: false)
        case .codeReviewFailed:
            return MergeWait(text: "\(lead) — \(L.t("automergebanner_code_review_failed"))", failed: true)
        default: return nil
        }
    }
}
