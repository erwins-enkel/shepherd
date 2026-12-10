import Foundation
import ShepherdAppCore
import ShepherdKit

/// The session's Claude Code `/goal` beside the plan chip (#3782), mirroring web `goal-chip.ts`.
/// Read-only: Go stays the plan gate's own release; Shepherd arms the goal server-side.
enum IOSGoalChip: Equatable {
    case held(condition: String)
    case active(condition: String)

    /// `held` shows only while planning (a held goal outside planning is stale); `active`
    /// shows in any phase. A blank condition or an unknown state shows nothing.
    init?(session: Session) {
        guard let condition = session.goalCondition?.trimmingCharacters(in: .whitespacesAndNewlines),
              !condition.isEmpty else { return nil }
        switch session.goalState?.known {
        case .active: self = .active(condition: condition)
        case .held where session.planPhase?.known == .planning: self = .held(condition: condition)
        default: return nil
        }
    }

    var condition: String {
        switch self {
        case .held(let condition), .active(let condition): condition
        }
    }

    /// Short badge text; the compact card badge drops the "· held" suffix like the web Herd card.
    func label(compact: Bool) -> String {
        if case .held = self, !compact { return L.t("goalchip_label_held") }
        return L.t("goalchip_label")
    }

    var accessibilityLabel: String {
        switch self {
        case .held(let condition): L.t("goalchip_aria_held", condition)
        case .active(let condition): L.t("goalchip_aria_active", condition)
        }
    }

    /// The tooltip's explanation as plain lines: no hover on the phone, so the plan panel shows it.
    var summary: String {
        switch self {
        case .held: L.t("goalchip_tip_held_summary")
        case .active: L.t("goalchip_tip_active_summary")
        }
    }

    var nextStep: String {
        switch self {
        case .held: L.t("goalchip_tip_on_go_body")
        case .active: L.t("goalchip_tip_what_it_does_body")
        }
    }
}
