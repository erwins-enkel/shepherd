import SwiftUI
import ShepherdKit

/// Claude Ship on an open GitHub PR (#4145, iOS #4166): the badge and its explanation.
/// The server already keeps Claude's Code Review and Approvals checks out of `checks`, so they
/// never read as failing CI; this only names what Claude Ship is doing. Nothing without a signal
/// (older servers omit the field) or once the PR is no longer open.
/// DRIFT: mirrors `ui/src/lib/components/ClaudeShipBadge.svelte` and `claudeShipExplanation` in
/// `ui/src/lib/tooltips/explanations.ts`.
public enum ClaudeShipCopy {
    public static func signal(_ git: GitState?) -> Components.Schemas.ClaudeShipSignal? {
        guard let git, git.state.known == .open else { return nil }
        return git.claudeShip
    }

    /// Claude Approvals waits on a human: pending, or failure (the check fails until approved).
    public static func waiting(_ signal: Components.Schemas.ClaudeShipSignal) -> Bool {
        switch signal.approvals?.known {
        case .pending, .failure: true
        default: false
        }
    }

    /// Amber while Approvals waits on a human, never red: nothing is broken. Muted otherwise.
    public static func badge(_ git: GitState?) -> SessionBadge? {
        guard let signal = signal(git) else { return nil }
        let waiting = waiting(signal)
        return .init(id: "claude-ship",
            text: L.t(waiting ? "claude_ship_badge_waiting" : "claude_ship_badge"),
            tint: waiting ? .orange : .secondary)
    }

    public static func explanation(_ signal: Components.Schemas.ClaudeShipSignal) -> RemoteExplanation {
        var rows = [L.t(signal.stewardWatching
            ? "tooltip_claude_ship_steward_watching" : "tooltip_claude_ship_steward_idle")]
        if let review = signal.codeReview {
            switch review.known {
            case .pending: rows.append(L.t("tooltip_claude_ship_review_running"))
            case .success: rows.append(L.t("tooltip_claude_ship_review_passed"))
            case .failure: rows.append(L.t("tooltip_claude_ship_review_failed"))
            default: rows.append(L.t("tooltip_claude_ship_review_done"))
            }
        }
        if let approvals = signal.approvals {
            if waiting(signal) { rows.append(L.t("tooltip_claude_ship_approvals_waiting")) }
            else if approvals.known == .success { rows.append(L.t("tooltip_claude_ship_approvals_ok")) }
            else { rows.append(L.t("tooltip_claude_ship_approvals_observe")) }
        }
        return RemoteExplanation(
            title: L.t("tooltip_claude_ship_title"),
            summary: L.t("tooltip_claude_ship_summary"),
            sections: [
                .init(label: L.t("tooltip_claude_ship_doing"), text: rows.map { "• \($0)" }.joined(separator: "\n")),
                .init(label: L.t("tooltip_claude_ship_shepherd"), text: L.t("tooltip_claude_ship_shepherd_body")),
            ])
    }
}
