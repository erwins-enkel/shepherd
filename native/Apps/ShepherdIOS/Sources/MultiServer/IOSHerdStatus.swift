import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Mutually exclusive global herd statuses, in top-bar and repo-heading order.
enum IOSHerdStatus: String, CaseIterable {
    case running, idle, blocked, merge

    static func of(rendered: SessionStatus, stage: HerdStage) -> Self? {
        switch rendered.known {
        case .running: return .running
        case .blocked: return .blocked
        case .idle, .done:
            if stage == .awaitingMerge || stage == .ready { return .merge }
            return rendered.known == .idle ? .idle : nil
        default: return nil
        }
    }

    var label: String {
        switch self {
        case .running: L.t("topbar_working_label")
        case .idle: L.t("topbar_idle_label")
        case .blocked: L.t("topbar_blocked_label")
        case .merge: L.t("topbar_merge_label")
        }
    }
    var glyph: String { self == .blocked ? "!" : self == .idle ? "◌" : "●" }
    var tint: Color {
        switch self {
        case .running: SessionListStyle.amber
        case .idle: SessionListStyle.muted
        case .blocked: SessionListStyle.red
        case .merge: SessionListStyle.green
        }
    }
    var summary: String {
        switch self {
        case .running: L.t("herd_repo_count_tip_running")
        case .idle: L.t("herd_repo_count_tip_idle")
        case .blocked: L.t("herd_repo_count_tip_blocked")
        case .merge: L.t("herd_repo_count_tip_merge")
        }
    }
    func hint(selected: Bool) -> String {
        "\(summary) \(selected ? L.t("herd_repo_count_tip_clear") : L.t("herd_repo_count_tip_filter", label))"
    }
}

enum IOSHerdLayout: String, CaseIterable {
    case stage, repo
    static let defaultsKey = "run.shepherd.ios.herdLayout"
    static let collapsedKey = "run.shepherd.ios.collapsedRepos"
}
