import Foundation
import ShepherdKit

/// Continue with… may move only a local isolated work branch. Placement supplies the
/// permitted machines in server order (own machine first), including clone-first targets.
public struct ContinueWithOptions {
    public let machines: [SessionHost]
    private let withoutCheckout: Set<String>
    public var pick: String?

    public init(session: Session? = nil, preview: PlacementPreview? = nil) {
        if let session, Self.canMove(session), let preview, preview.active,
           let machines = preview.machines, machines.count >= 2 {
            self.machines = machines
            withoutCheckout = Set(preview.withoutCheckout ?? [])
            pick = machines.first?.instanceId
        } else {
            machines = []; withoutCheckout = []; pick = nil
        }
    }

    public static func canMove(_ session: Session) -> Bool {
        session.host == nil && session.isolated == true && session.branch?.isEmpty == false
    }

    /// Keeping the own machine, or having no choice at all, always means replacement.
    public var target: SessionHost? {
        guard pick != machines.first?.instanceId else { return nil }
        return machines.first { $0.instanceId == pick }
    }

    public func label(_ machine: SessionHost) -> String {
        PlacementCopy.machineLabel(machine, clone: withoutCheckout.contains(machine.instanceId))
    }

    public static func moveRequest(target: SessionHost, choice: ComposeReplaceRequest) -> SessionMoveRequest {
        .init(target: .init(instanceId: target.instanceId), agentProvider: choice.agentProvider,
              model: choice.model, effort: choice.effort,
              handoffMode: choice.handoffMode.map { $0 == .summarize ? .summarize : .resume })
    }
}

/// The same notices and coded refusals as ExperimentPicker.svelte. Keep these pure so
/// clients can report outcomes without inventing retries for uncertain dispatches.
public enum ContinueWithCopy {
    public static func replaceNote(_ session: Session) -> ActionNote? {
        guard let handoff = session.providerHandoff else { return nil }
        if handoff.phase.value1 != .observed { return .info(L.t("handoff_waiting")) }
        return handoff.gaps.isEmpty ? nil : .info(L.t("handoff_partial"))
    }

    public static func moveNote(_ result: SessionMoveResponse, machine: String) -> ActionNote? {
        var lines: [String] = []
        if result.held == true { lines.append(L.t("experiment_move_held", machine)) }
        if !result.archived { lines.append(L.t("experiment_move_not_archived", machine)) }
        guard !lines.isEmpty else { return nil }
        let text = lines.joined(separator: "\n")
        return result.archived ? .info(text) : .warning(text)
    }

    public static func replaceFailure(_ error: any Error) -> String {
        codeAndMessage(error)?.0.hasPrefix("handoff_") == true
            ? L.t("handoff_failed") : L.t("experiment_action_failed")
    }

    public static func moveFailure(_ error: any Error, machine: String) -> String {
        if let (code, message) = codeAndMessage(error) {
            switch code {
            case "move_target_unknown": return L.t("experiment_move_unknown", machine)
            case "handoff_push_failed", "handoff_commit_failed": return L.t("experiment_move_push_failed", message)
            case "move_merging": return L.t("experiment_move_merging")
            case "move_no_branch": return L.t("experiment_move_no_branch")
            case "move_unsupported_kind": return L.t("experiment_move_unsupported")
            case "handoff_in_progress", "in_progress": return L.t("experiment_move_in_progress")
            case "move_project_missing_here": return L.t("experiment_move_project_missing_here")
            default: break
            }
        }
        return PlacementCopy.failure(error, machine: machine) ?? L.t("experiment_action_failed")
    }

    /// The move may have started on the target (no answer, or the request may have gone
    /// through): the sheet must not offer the same confirm again — no second start.
    public static func isUncertain(_ error: any Error) -> Bool {
        codeAndMessage(error)?.0 == "move_target_unknown" || PlacementCopy.isUnanswered(error)
            || { if case .serverFailure? = error as? ShepherdError { true } else { false } }()
    }

    private static func codeAndMessage(_ error: any Error) -> (String, String)? {
        switch error as? ShepherdError {
        case .conflict(let code?, let message), .upstreamFailure(let code?, let message): (code, message)
        default: nil
        }
    }
}
