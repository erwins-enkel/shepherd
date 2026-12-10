import Foundation
import ShepherdKit

/// A finished epic's facts, independent of merge readiness. Success always uses quiet slate.
/// Views only render this value; only the owning model may confirm it.
public struct EpicOutcomeRow: Identifiable, Sendable {
    public struct Fact: Identifiable, Sendable {
        public var id: String { label }
        public let label: String
        public let value: String
    }

    public struct Child: Identifiable, Sendable {
        public let id: Int
        public let identity: String
        public let title: String?
        public let integrated: Bool
        public let issueURL: URL?
        public let prURL: URL?
        public let prLabel: String?
        public let note: String?
    }

    public let id: String
    public let identity: String
    public let repoName: String
    public let title: String
    public let succeeded: Bool
    public let chip: String
    public let ago: String?
    public let stamp: String
    public let summary: String
    public let ackLabel: String
    public let busyLabel: String
    public let ackHint: String
    public let ackFailure: String
    public let canAck: Bool
    public let migrationWarning: String?
    public let issueURL: URL?
    public let landingURL: URL?
    public let childrenHeading: String
    public let children: [Child]
    public let steps: [CompletedEpicCard.Step]
    public let subtasksDone: String
    public let facts: [Fact]
    public let expandLabel: String
    public let collapseLabel: String

    public static func isSucceeded(_ epic: CompletedEpic) -> Bool {
        epic.outcome?.rawValue == "landed" || epic.outcome?.rawValue == "incremental"
    }

    public static func successTime(_ epic: CompletedEpic) -> Int { epic.succeededAt ?? epic.completedAt }

    public static func successStamp(_ time: Int, locale: Locale = .current) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return formatter.string(from: Date(timeIntervalSince1970: Double(time) / 1_000))
    }

    /// Same external-forge URL policy as the web: only safe HTTP(S) links.
    private static func safeURL(_ text: String?) -> URL? {
        guard let text, let url = URL(string: text),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""), url.host != nil else { return nil }
        return url
    }

    public init(_ epic: CompletedEpic, now: Int, acknowledging: Bool = false) {
        let succeeded = Self.isSucceeded(epic)
        let at = Self.successTime(epic)
        let total = epic.children.count
        let included = epic.children.filter(\.integrated).count
        let incremental = epic.outcome?.rawValue == "incremental"
        let pending = !epic.migrationPaths.isEmpty && epic.migrationsAckedAt == nil
        let age = CompletedEpicsBand.ago(now - at)
        id = CompletedEpicsBand.key(epic)
        identity = L.t("integrated_epics_identity", String(epic.parentIssueNumber))
        repoName = epic.repoPath.split(separator: "/").last.map(String.init) ?? epic.repoPath
        title = epic.parentTitle
        self.succeeded = succeeded
        chip = succeeded ? L.t("succeeded_epics_chip") : L.t("epic_history_closed_chip")
        ago = succeeded ? L.t("succeeded_epics_ago", age) : nil
        stamp = Self.successStamp(at)
        if !succeeded {
            summary = L.t("epic_history_closed_body")
        } else if incremental {
            summary = L.t("succeeded_epics_short_incremental", String(total))
        } else if let number = epic.landingPrNumber {
            summary = L.t("succeeded_epics_short_landed", String(included), String(total), String(number))
        } else {
            summary = L.t("succeeded_epics_short_landed_nonum", String(included), String(total))
        }
        busyLabel = L.t("succeeded_epics_ack_busy")
        ackLabel = acknowledging ? busyLabel : pending ? L.t("succeeded_epics_ack_migrations") : L.t("succeeded_epics_ack")
        ackHint = L.t("succeeded_epics_ack_hint")
        ackFailure = L.t("succeeded_epics_ack_failed")
        canAck = succeeded && epic.acknowledgedAt == nil
        migrationWarning = pending ? L.t("epic_migrations_pending", String(epic.migrationPaths.count)) : nil
        let ref = epic.children.first(where: { !$0.url.isEmpty })?.url
        issueURL = Self.safeURL(ref?.replacingOccurrences(of: #"/\d+/?$"#, with: "/\(epic.parentIssueNumber)", options: .regularExpression))
        landingURL = Self.safeURL(epic.landingPrUrl)
        childrenHeading = L.t("succeeded_epics_children_heading", String(included), String(total))
        children = epic.children.map { child in
            Child(id: child.number, identity: "#\(child.number)", title: child.title == "#\(child.number)" ? nil : child.title,
                integrated: child.integrated, issueURL: Self.safeURL(child.url),
                prURL: child.integrated ? Self.safeURL(child.prUrl) : nil,
                prLabel: child.integrated && (child.prUrl != nil || child.prNumber != nil)
                    ? child.prNumber.map { L.t("integrated_epics_pr_ref", String($0)) } ?? L.t("integrated_epics_pr_ref_nonum") : nil,
                note: child.integrated ? nil : L.t("integrated_epics_child_closed"))
        }
        subtasksDone = "\(L.t("epic_history_done_label")) \(included)/\(total)"
        if succeeded {
            facts = [
                Fact(label: L.t("epic_history_completed_label"), value: stamp),
                Fact(label: L.t("epic_history_confirmed_label"), value: epic.acknowledgedAt.map { Self.successStamp($0) }
                    ?? L.t("epic_history_unconfirmed")),
            ]
        } else {
            facts = [Fact(label: subtasksDone, value: Self.successStamp(epic.completedAt))]
        }
        expandLabel = L.t("integrated_epics_expand_aria", String(epic.parentIssueNumber))
        collapseLabel = L.t("integrated_epics_collapse_aria", String(epic.parentIssueNumber))
        let closed = L.t("succeeded_epics_path_closed", String(epic.parentIssueNumber))
        if !succeeded { steps = [] }
        else if incremental {
            steps = [
                .init(id: 0, label: L.t("succeeded_epics_path_tasks_incremental"), value: String(total), detail: nil, marker: .done, url: nil),
                .init(id: 1, label: closed, value: L.t("succeeded_epics_path_no_landing"), detail: nil, marker: .done, url: nil),
            ]
        } else {
            steps = [
                .init(id: 0, label: L.t("integrated_epics_path_tasks"), value: "\(included)/\(total)", detail: nil, marker: .done, url: nil),
                .init(id: 1, label: L.t("integrated_epics_path_collected"), value: L.t("integrated_epics_path_pr_count", String(included)),
                    detail: epic.integrationBranch, marker: .done, url: nil),
                .init(id: 2, label: epic.landingPrNumber.map { L.t("integrated_epics_path_landing", String($0)) }
                    ?? L.t("integrated_epics_path_landing_nonum"), value: L.t("integrated_epics_child_merged_ago", age), detail: nil, marker: .done, url: landingURL),
                .init(id: 3, label: L.t("integrated_epics_path_landed"), value: closed, detail: nil, marker: .done, url: nil),
            ]
        }
    }
}
