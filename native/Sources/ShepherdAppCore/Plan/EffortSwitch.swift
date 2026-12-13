import Foundation
import ShepherdKit

/// Plan-gated effort switch (#3434) as the Go surfaces read it; mirrors ui `effort-switch.ts`.
///
/// - `withheld`: Go did not happen because the switch to the execution effort was not made
///   (agent busy) or not confirmed. Only on an approved gate still in planning, where Retry Go and
///   Go at planning effort can still release it.
/// - `notRestored`: a re-gate could not put the planning effort back. Informational only.
public enum EffortSwitchState: Equatable, Sendable {
    case withheld(PlanGoRefusal, effort: String)
    case notRestored(effort: String)

    /// Resolve the gate's failure code. `localCode` is the 409 code from the Go request itself,
    /// used until the gate update carrying the same code arrives.
    public static func resolve(session: Session, gate: PlanGate?, localCode: PlanGoRefusal? = nil) -> Self? {
        let raw = gate?.effortSwitchError?.rawValue ?? localCode?.rawValue
        switch raw {
        case "busy", "unconfirmed":
            guard gate?.approved == true, session.planPhase?.known == .planning,
                  let code = PlanGoRefusal(rawValue: raw ?? "") else { return nil }
            return .withheld(code, effort: tierLabel(session.executionEffort))
        case "restore_skipped", "restore_unconfirmed":
            // The tier still in force: the last confirmed one, else the stored planning effort.
            return .notRestored(effort: tierLabel(session.activeEffort ?? session.effort))
        default: return nil
        }
    }

    /// One-line statement of the state.
    public var line: String {
        switch self {
        case .withheld(.busy, let effort): L.t("effort_switch_withheld_busy", effort)
        case .withheld(.unconfirmed, let effort): L.t("effort_switch_withheld_unconfirmed", effort)
        case .notRestored(let effort): L.t("effort_switch_not_restored", effort)
        }
    }

    public var isWithheld: Bool { if case .withheld = self { true } else { false } }

    /// Localized label of an effort tier; nil/unknown → the provider default.
    public static func tierLabel(_ tier: String?) -> String {
        switch tier {
        case "low": L.t("effort_label_low")
        case "medium": L.t("effort_label_medium")
        case "high": L.t("effort_label_high")
        case "xhigh": L.t("effort_label_xhigh")
        case "max": L.t("effort_label_max")
        case "ultra": L.t("effort_label_ultra")
        default: L.t("effort_default")
        }
    }
}
