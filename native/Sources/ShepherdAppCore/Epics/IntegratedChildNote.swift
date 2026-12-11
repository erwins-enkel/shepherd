import Foundation
import ShepherdKit

/// #3016: the herd's note on a session whose PR its epic integrated — merged work, not active epic
/// work. A local one only says so; one on another machine also says how its settle there stands
/// and what, if anything, the operator can do about it. The server settles it by itself; the
/// note only reports. DRIFT: mirrors `ui/src/lib/integrated-child-note.ts`.
public struct IntegratedChildNote: Equatable, Sendable {
    public enum Tone: Equatable, Sendable { case warn, quiet }

    public let parentIssueNumber: Int
    /// The machine the session runs on; nil for a session of the server itself.
    public let host: SessionHost?
    /// Why its settle on `host` is still open; nil when nothing is known to be open.
    public let settle: RemoteSettleReason?

    public init(parentIssueNumber: Int, host: SessionHost?, settle: RemoteSettleReason?) {
        self.parentIssueNumber = parentIssueNumber
        self.host = host
        self.settle = settle
    }

    /// A session whose own PR is the one its epic integrated for its child (`integratedPrNumber`,
    /// absent from an older server): an issue merely closed, a PR merged elsewhere or an
    /// integration without a known PR never qualifies — the web's `isIntegratedMember`.
    public static func isIntegrated(_ child: EpicChild?, git: GitState?) -> Bool {
        guard let pr = child?.integratedPrNumber, let git else { return false }
        return git.state.rawValue == "merged" && git.number == pr
    }

    /// Reasons the operator has to act on: shown in the warn tone, the others in the quiet one.
    public var tone: Tone {
        switch settle?.known {
        case .held, .notMergedThere, .rejected, .unsupported: .warn
        default: .quiet
        }
    }

    /// A reason this client does not know yet (an open enum) reads as an ongoing settle.
    private var reason: RemoteSettleReasonKnown { settle?.known ?? .requested }

    /// The chip's text.
    public var label: String {
        let parent = String(parentIssueNumber)
        guard let host else { return L.t("integrated_chip", parent) }
        return L.t("integrated_chip_remote", parent, host.name, Self.status(reason))
    }

    /// The chip's explanation: what happened, what happens now, and what the operator can do.
    public var explanation: RemoteExplanation {
        let title = L.t("integrated_tip_title", String(parentIssueNumber))
        guard let host else {
            return RemoteExplanation(title: title, summary: L.t("integrated_tip_summary_local"), sections: [
                .init(label: L.t("integrated_tip_happens"), text: L.t("integrated_local_happens")),
                .init(label: L.t("integrated_tip_todo"), text: L.t("integrated_local_todo")),
            ])
        }
        return RemoteExplanation(title: title, summary: L.t("integrated_tip_summary_remote", host.name), sections: [
            .init(label: L.t("integrated_tip_happens"), text: Self.happens(reason, host.name)),
            .init(label: L.t("integrated_tip_todo"), text: Self.todo(reason, host.name)),
        ])
    }

    private static func status(_ reason: RemoteSettleReasonKnown) -> String {
        switch reason {
        case .offline: L.t("integrated_offline_status")
        case .busy: L.t("integrated_busy_status")
        case .held: L.t("integrated_held_status")
        case .notMergedThere: L.t("integrated_not_merged_there_status")
        case .rejected: L.t("integrated_rejected_status")
        case .unsupported: L.t("integrated_unsupported_status")
        case .failed: L.t("integrated_failed_status")
        case .requested: L.t("integrated_requested_status")
        }
    }

    private static func happens(_ reason: RemoteSettleReasonKnown, _ host: String) -> String {
        switch reason {
        case .offline: L.t("integrated_offline_happens", host)
        case .busy: L.t("integrated_busy_happens", host)
        case .held: L.t("integrated_held_happens", host)
        case .notMergedThere: L.t("integrated_not_merged_there_happens", host)
        case .rejected: L.t("integrated_rejected_happens", host)
        case .unsupported: L.t("integrated_unsupported_happens", host)
        case .failed: L.t("integrated_failed_happens", host)
        case .requested: L.t("integrated_requested_happens", host)
        }
    }

    private static func todo(_ reason: RemoteSettleReasonKnown, _ host: String) -> String {
        switch reason {
        case .offline: L.t("integrated_offline_todo", host)
        case .busy: L.t("integrated_busy_todo", host)
        case .held: L.t("integrated_held_todo", host)
        case .notMergedThere: L.t("integrated_not_merged_there_todo")
        case .rejected: L.t("integrated_rejected_todo", host)
        case .unsupported: L.t("integrated_unsupported_todo", host)
        case .failed: L.t("integrated_failed_todo")
        case .requested: L.t("integrated_requested_todo", host)
        }
    }
}

/// #3016: an open settle as a repo's drain status lists it. It outlives the epic's record, which
/// the server drops once every child is merged.
public struct PendingSettle: Equatable, Sendable, Identifiable {
    public let issueNumber: Int
    public let parentIssueNumber: Int
    public let host: SessionHost
    public let sessionId: String
    public let reason: RemoteSettleReason
    /// The server's checkout of the repo whose drain reports it.
    public let repoPath: String

    /// Keyed by its machine and its session there, so a same-named session elsewhere never matches.
    public var id: String { Self.key(instance: host.instanceId, session: sessionId) }
    public static func key(instance: String, session: String) -> String { "\(instance)\u{1}\(session)" }

    public var note: IntegratedChildNote {
        .init(parentIssueNumber: parentIssueNumber, host: host, settle: reason)
    }

    public var accessibilityLabel: String {
        L.t("integrated_pending_row_aria", String(issueNumber), host.name)
    }

    /// Every open settle the drain statuses report, first one per session; none from an older
    /// server that does not send `remoteSettle`.
    public static func all(_ drain: [DrainStatus]) -> [PendingSettle] {
        var seen: Set<String> = []
        return drain.flatMap { status in
            (status.remoteSettle ?? []).map {
                PendingSettle(issueNumber: $0.issueNumber, parentIssueNumber: $0.parentIssueNumber, host: $0.host,
                    sessionId: $0.sessionId, reason: $0.reason, repoPath: status.repoPath)
            }
        }.filter { seen.insert($0.id).inserted }
    }

    /// The note for a listed session: what epic grouping noted (`grouped`), with the drain's open
    /// settle filling in what it knows — or the drain's alone once the epic's record is gone.
    public static func note(_ grouped: IntegratedChildNote?, open: PendingSettle?) -> IntegratedChildNote? {
        guard let open else { return grouped }
        return .init(parentIssueNumber: grouped?.parentIssueNumber ?? open.parentIssueNumber,
            host: grouped?.host ?? open.host, settle: grouped?.settle ?? open.reason)
    }
}
