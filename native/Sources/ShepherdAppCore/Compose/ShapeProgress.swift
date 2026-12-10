import Foundation
import ShepherdKit

/// How long a running shaping round has waited (web: `new-task/shape.ts`).
public enum ShapeWait: Equatable, Sendable { case reading, long, closing }

/// The wait while a shaping round runs. The server reports nothing until the round is done, so
/// the only honest progress is the clock: how long it has run and how close the deadline is.
/// Nothing here invents a phase or a percentage; the server alone gives up.
public enum ShapeProgress {
    /// Mirrors the round's server deadline (`timeoutMs` in src/task-shape.ts).
    public static let timeout: TimeInterval = 180
    static let longAfter: TimeInterval = 45
    static let closingAfter: TimeInterval = 150
    public static let tipCount = 4
    static let tipEvery: TimeInterval = 7

    public static func wait(_ elapsed: TimeInterval) -> ShapeWait {
        if elapsed >= closingAfter { return .closing }
        if elapsed >= longAfter { return .long }
        return .reading
    }

    /// Time left before the server gives up, never negative.
    public static func remaining(_ elapsed: TimeInterval) -> TimeInterval { max(0, timeout - elapsed) }

    /// The hint advances every 7 s, shifted by the operator's own paging (which may be negative).
    public static func tipIndex(_ elapsed: TimeInterval, offset: Int) -> Int {
        let auto = Int(max(0, elapsed) / tipEvery)
        return ((auto + offset) % tipCount + tipCount) % tipCount
    }

    /// The wait's phase; it changes at most three times a round, so VoiceOver may announce it.
    public static func waitCopy(_ wait: ShapeWait) -> String {
        switch wait {
        case .reading: L.t("shape_running")
        case .long: L.t("native_compose_shape_wait_long")
        case .closing: L.t("shape_wait_closing")
        }
    }

    /// "m:ss" so far; from the closing phase the time left instead.
    public static func clock(_ elapsed: TimeInterval) -> String {
        wait(elapsed) == .closing ? L.t("shape_clock_remaining", minuteSecond(remaining(elapsed))) : minuteSecond(elapsed)
    }

    public static func minuteSecond(_ seconds: TimeInterval) -> String {
        let whole = Int(max(0, seconds))
        return String(format: "%d:%02d", whole / 60, whole % 60)
    }

    /// Facts true of every round, not filler. `tipCount` entries.
    public static func tip(_ index: Int) -> String {
        switch index {
        case 0: L.t("shape_tip_questions")
        case 1: L.t("shape_tip_no_session")
        case 2: L.t("shape_tip_brief")
        default: L.t("shape_tip_deadline", String(Int(timeout / 60)))
        }
    }

    /// The CLI and model a round starts with ("Claude Code · Opus (latest)").
    public static func engineLabel(provider: AgentProvider, model: String) -> String {
        let cli = provider == .codex ? L.t("agent_provider_codex") : L.t("agent_provider_claude")
        return "\(cli) · \(ModelGuidance.configuredModelLabel(model))"
    }

    /// Who is shaping, where to change it, and what a change does to the round on screen.
    public static func engineExplanation(_ engine: String) -> RemoteExplanation {
        RemoteExplanation(title: L.t("shape_engine_tip_title"), summary: L.t("shape_engine_tip_summary", engine), sections: [
            .init(label: L.t("shape_engine_tip_change_label"), text: L.t("native_compose_shape_engine_change")),
            .init(label: L.t("shape_engine_tip_effect_label"), text: L.t("native_compose_shape_engine_effect")),
            .init(label: L.t("shape_engine_tip_default_label"), text: L.t("shape_engine_tip_default")),
            .init(label: L.t("shape_engine_tip_cost_label"), text: L.t("shape_engine_tip_cost")),
        ])
    }
}

/// Forward-compatible copy for a round's optional verdict (web: new-task/shape.ts).
public enum ShapeVerdictCopy {
    public static func style(_ verdict: Components.Schemas.ShapeVerdict?) -> Components.Schemas.ShapeStyleKnown? {
        verdict?.style.known
    }

    public static func label(_ style: Components.Schemas.ShapeStyleKnown) -> String {
        switch style {
        case .prescribing: L.t("shape_verdict_prescribing")
        case .describing: L.t("shape_verdict_describing")
        }
    }

    public static func missing(_ verdict: Components.Schemas.ShapeVerdict?) -> [Components.Schemas.ShapeMissingKnown] {
        let known = Set(verdict?.missing.compactMap(\.known) ?? [])
        return [.symptom, .outcome, .acceptance].filter { known.contains($0) }
    }

    public static func missingLine(_ verdict: Components.Schemas.ShapeVerdict?) -> String? {
        guard let verdict else { return nil }
        if verdict.missing.isEmpty { return L.t("shape_verdict_complete") }
        let labels = missing(verdict).map { item in
            switch item {
            case .symptom: L.t("shape_verdict_missing_symptom")
            case .outcome: L.t("shape_verdict_missing_outcome")
            case .acceptance: L.t("shape_verdict_missing_acceptance")
            }
        }
        return labels.isEmpty ? nil : L.t("shape_verdict_missing", labels.joined(separator: " · "))
    }

    public static var explanation: RemoteExplanation {
        RemoteExplanation(title: L.t("shape_verdict_tip_title"), summary: L.t("shape_verdict_tip_summary"), sections: [
            .init(label: L.t("shape_verdict_prescribing"), text: L.t("shape_verdict_tip_prescribing")),
            .init(label: L.t("shape_verdict_describing"), text: L.t("shape_verdict_tip_describing")),
            .init(label: L.t("shape_verdict_tip_missing_label"), text: L.t("shape_verdict_tip_missing")),
        ])
    }
}
