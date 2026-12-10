import Foundation
import ShepherdKit
import Testing
@testable import ShepherdAppCore
extension CoreSeamTests {
/// #3998: the iOS handoff strip reads the web's `ProviderHandoffStatus.svelte` copy.
@Suite struct ProviderHandoffCopyTests {
    private static func handoff(_ phase: ProviderHandoffStatus.PhasePayload, gaps: [String] = [],
                                sourceStopped: Bool? = nil, waiting: Bool? = nil) -> ProviderHandoffStatus {
        .init(sourceStopped: sourceStopped, waitingForOperator: waiting, id: "h1", phase: phase,
              sourceProvider: .claude, targetProvider: .codex, gaps: gaps, omitted: 0)
    }

    @Test func phasesRouteAndWaitingNotesFollowTheWeb() {
        let pending = ProviderHandoffCopy(Self.handoff(.init(known: .pending)))
        #expect(pending.summary == "\(L.t("handoff_title")): \(L.t("handoff_phase_pending"))")
        #expect(pending.route == L.t("handoff_route", "Claude Code", "Codex"))
        #expect(pending.notes == [L.t("handoff_waiting")])
        #expect(pending.tone == .attention)

        let observed = ProviderHandoffCopy(Self.handoff(.init(known: .observed), waiting: true))
        #expect(observed.phase == L.t("handoff_observed"))
        #expect(observed.notes == [L.t("handoff_summary_waiting")])
        #expect(observed.tone == .quiet)
    }

    @Test func uncertainOrFailedDeliveryWarnsAndSaysItIsNeverReplayed() {
        for phase in [ProviderHandoffStatus.PhasePayload(known: .uncertain), .init(known: .failed)] {
            let copy = ProviderHandoffCopy(Self.handoff(phase))
            #expect(copy.tone == .warning)
            #expect(copy.notes == [L.t("handoff_failed")])
        }
        let unchanged = ProviderHandoffCopy(Self.handoff(.init(known: .failed), sourceStopped: false))
        #expect(unchanged.notes == [L.t("handoff_source_unchanged")])
    }

    @Test func gapsCollapseToTheirExplanationsOnce() {
        let copy = ProviderHandoffCopy(Self.handoff(.init(known: .observed),
            gaps: ["git:dirty", "git:unknown", "plan:changed", "evidence:omitted", "transcript:truncated", "other"]))
        #expect(copy.partial)
        #expect(copy.tone == .attention)
        #expect(copy.gaps == [L.t("handoff_git_gap"), L.t("handoff_plan_gap"), L.t("handoff_storage_gap"),
                              L.t("handoff_transcript_gap")])
    }

    @Test func anUnknownPhaseReadsAsPausedAndStillWaiting() throws {
        let data = Data(#"{"id":"h2","phase":"rerouting","sourceProvider":"codex","targetProvider":"claude","gaps":[],"omitted":0}"#.utf8)
        let decoded = try JSONDecoder().decode(ProviderHandoffStatus.self, from: data)
        #expect(decoded.phase.rawValue == "rerouting")
        let copy = ProviderHandoffCopy(decoded)
        #expect(copy.phase == L.t("handoff_paused"))
        #expect(copy.notes == [L.t("handoff_waiting")])
        #expect(copy.tone == .attention)
    }
}
}
