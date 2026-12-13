import Foundation
import ShepherdKit

/// The detail view's progress strip on Chat and Terminal (#4289, web #3911): `bottom-strip.ts`
/// with the in-flight tier of `review-banner.ts`, `ci-banner.ts` and `auto-merge-banner.ts`.
/// One strip at a time, in the web's order: a running review, then the pulse strip (rendered by
/// `IOSPulseActionStrip`), then CI, then full auto-merge. Read-only: it derives everything from
/// state the client already holds and sends no request of its own.
public enum ProgressStripRules {
    public enum Strip: Equatable, Sendable {
        /// A critic or plan review runs. `watch`: its result cannot be pasted into this session.
        case review(watch: Bool)
        /// CI is still running on the open PR.
        case ci(number: Int?)
        /// The merge train holds this PR; `code` is the server's wait code.
        case autoMerge(code: String, operatorOwned: Bool)
    }

    /// `OPERATOR_CODES` in auto-merge-banner.ts: holds only the operator can clear.
    static let operatorCodes: Set<String> = ["critic_error", "rebase_cap", "merge_backoff", "manual_steps",
        "stacked", "migrations", "signoff", "protection_blocked", "approval_pending", "steward_behind",
        "no_ci", "checks_absent"]

    /// The strip to show, or nil. `pulseShown`: the pulse strip already claims the slot.
    /// `mergeCard`: the merge card is visible and already names PR Steward's wait.
    public static func strip(
        sessionID: String, git: GitState?, criticReviewing: Bool, planReviewing: Bool,
        verdict: ReviewVerdict?, autoAddressOn: Bool, pulseShown: Bool,
        automation: [Components.Schemas.AutoMergeStatus], handedBack: Bool, mergeCard: Bool
    ) -> Strip? {
        if planReviewing { return .review(watch: false) }
        if criticReviewing { return .review(watch: !criticSteerCanLand(autoAddressOn: autoAddressOn, verdict: verdict)) }
        if pulseShown { return nil }
        if let git, git.state.known == .open, git.checks.known == .pending { return .ci(number: git.number) }
        guard let code = waitCode(automation, sessionID: sessionID) else { return nil }
        if mergeCard, ClaudeShipCopy.mergeWait(code) != nil { return nil }
        return .autoMerge(code: code, operatorOwned: handedBack || operatorOwned(code, autoAddressOn: autoAddressOn))
    }

    /// `criticSteerCanLand`: auto-address on and the streak under its cap (no verdict = round 0).
    public static func criticSteerCanLand(autoAddressOn: Bool, verdict: ReviewVerdict?) -> Bool {
        guard autoAddressOn else { return false }
        guard let verdict else { return true }
        return verdict.addressRound < verdict.addressCap
    }

    /// `waitCodeFor`: this session's wait code on any repo's train status.
    public static func waitCode(_ automation: [Components.Schemas.AutoMergeStatus], sessionID: String) -> String? {
        automation.lazy.compactMap { $0.waiting?.first { $0.sessionId == sessionID } }.first
            .map { $0.code.value1?.rawValue ?? $0.code.value2 ?? "" }
            .flatMap { $0.isEmpty ? nil : $0 }
    }

    static func operatorOwned(_ code: String, autoAddressOn: Bool) -> Bool {
        code == "changes_requested" ? !autoAddressOn : operatorCodes.contains(code)
    }

    /// The strip's one line. `sha` is the PR head, for the critic-pending wait.
    public static func text(_ strip: Strip, sha: String?, handedBack: Bool) -> String {
        switch strip {
        case .review(let watch):
            return L.t(watch ? "reviewbanner_watch" : "reviewbanner_calm")
        case .ci(let number):
            return L.t("cibanner_running_bare") + (number.map { " · " + L.t("cibanner_pr", String($0)) } ?? "")
        case .autoMerge(let code, let operatorOwned):
            let lead = L.t(operatorOwned ? "automergebanner_operator_lead" : "automergebanner_shepherd_lead")
            guard let reason = reason(code, operatorOwned: operatorOwned, sha: sha, handedBack: handedBack) else { return lead }
            return lead + " — " + reason
        }
    }

    /// `reason` in AutoMergeBanner.svelte; nil for a code this build does not know.
    static func reason(_ code: String, operatorOwned: Bool, sha: String?, handedBack: Bool) -> String? {
        if handedBack { return L.t("automergebanner_handed_back") }
        switch code {
        case "critic_pending": return L.t("automergebanner_critic_pending", String((sha ?? "").prefix(7)))
        case "changes_requested":
            return L.t(operatorOwned ? "automergebanner_changes_manual" : "automergebanner_changes_auto")
        case "merge_backoff": return L.t("automergebanner_merge_backoff")
        case "conflict": return L.t("automergebanner_conflict")
        case "checks_pending": return L.t("automergebanner_checks_pending")
        case "checks_failed": return L.t("automergebanner_checks_failed")
        case "not_mergeable": return L.t("automergebanner_not_mergeable")
        case "protection_blocked": return L.t("automergebanner_protection_blocked")
        case "approval_pending": return L.t("automergebanner_approval_pending")
        case "code_review_pending": return L.t("automergebanner_code_review_pending")
        case "code_review_failed": return L.t("automergebanner_code_review_failed")
        case "steward_watching": return L.t("automergebanner_steward_watching")
        case "steward_behind": return L.t("automergebanner_steward_behind")
        case "behind": return L.t("automergebanner_behind")
        case "rebase_cap": return L.t("automergebanner_rebase_cap")
        case "signoff": return L.t("automergebanner_signoff")
        case "critic_error": return L.t("automergebanner_critic_error")
        case "stacked": return L.t("automergebanner_stacked")
        case "manual_steps": return L.t("automergebanner_manual_steps")
        case "migrations": return L.t("automergebanner_migrations")
        case "no_ci": return L.t("automergebanner_no_ci")
        case "checks_absent": return L.t("automergebanner_checks_absent")
        case "queued": return L.t("automergebanner_queued")
        default: return nil
        }
    }
}
