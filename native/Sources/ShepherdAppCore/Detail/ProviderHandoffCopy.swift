import Foundation
import ShepherdKit

/// What a session's CLI handoff (#3987) shows: its phase, the route, whether automatic work is
/// still waiting and which context gaps the new agent has to check. Mirrors the web's
/// `ProviderHandoffStatus.svelte`; a phase this client does not know reads as a paused handoff
/// that is still waiting, never as delivered.
public struct ProviderHandoffCopy: Equatable, Sendable {
    public enum Tone: Equatable, Sendable { case quiet, attention, warning }

    public let phase: String
    public let partial: Bool
    public let route: String
    public let notes: [String]
    public let gaps: [String]
    public let tone: Tone

    public init(_ handoff: ProviderHandoffStatus) {
        let known = handoff.phase.known
        phase = switch known {
        case .preparing: L.t("handoff_phase_preparing")
        case .stopped: L.t("handoff_phase_stopped")
        case .bootstrap: L.t("handoff_phase_bootstrap")
        case .pending: L.t("handoff_phase_pending")
        case .sent: L.t("handoff_phase_sent")
        case .observed: L.t("handoff_observed")
        case .uncertain: L.t("handoff_phase_uncertain")
        case .failed: L.t("handoff_phase_failed")
        case nil: L.t("handoff_paused")
        }
        route = L.t("handoff_route", Self.name(handoff.sourceProvider), Self.name(handoff.targetProvider))
        var notes: [String] = []
        if known == .failed, handoff.sourceStopped == false {
            notes.append(L.t("handoff_source_unchanged"))
        } else if known == .failed || known == .uncertain {
            // Held or uncertain: the server never replays it; the operator checks before retrying.
            notes.append(L.t("handoff_failed"))
        } else if known != .observed {
            notes.append(L.t("handoff_waiting"))
        }
        if handoff.waitingForOperator == true { notes.append(L.t("handoff_summary_waiting")) }
        self.notes = notes
        var gaps: [String] = []
        for gap in handoff.gaps.map(Self.gapText) where !gaps.contains(gap) { gaps.append(gap) }
        self.gaps = gaps
        partial = !gaps.isEmpty
        tone = known == .failed || known == .uncertain ? .warning
            : known == .observed && gaps.isEmpty ? .quiet : .attention
    }

    /// The collapsed line: "Context handoff: <phase>". Partial context shows as its tone and
    /// the expanded `handoff_partial` sentence, which is too long for one phone line.
    public var summary: String { "\(L.t("handoff_title")): \(phase)" }

    static func gapText(_ gap: String) -> String {
        if gap.hasPrefix("git") { return L.t("handoff_git_gap") }
        if gap.hasPrefix("plan") { return L.t("handoff_plan_gap") }
        if gap.hasPrefix("evidence") { return L.t("handoff_storage_gap") }
        return L.t("handoff_transcript_gap")
    }

    static func name(_ provider: AgentProvider) -> String {
        switch provider {
        case .claude: "Claude Code"
        case .codex: "Codex"
        }
    }
}
