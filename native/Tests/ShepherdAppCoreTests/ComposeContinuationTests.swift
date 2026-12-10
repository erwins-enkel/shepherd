import Foundation
import ShepherdKit
import Testing
@testable import ShepherdAppCore

extension CoreSeamTests {
    @MainActor @Suite struct ComposeContinuationTests {
        let own = SessionHost(instanceId: "own", name: "Mac", platform: .init(known: .macos))
        let other = SessionHost(instanceId: "linux", name: "Linux", platform: .init(known: .linux))

        @Test func machineOptionsRequireLocalIsolatedBranchAndActiveAlternatives() {
            var session = PreviewData.session()
            session.isolated = true; session.branch = "work/continue"
            let preview = PlacementPreview(active: true, machines: [own, other], withoutCheckout: ["linux"])
            var options = ContinueWithOptions(session: session, preview: preview)
            #expect(options.machines == [own, other])
            #expect(options.pick == "own")
            #expect(options.target == nil)
            options.pick = "linux"
            #expect(options.target == other)
            #expect(options.label(other) == PlacementCopy.machineLabel(other, clone: true))
            options.pick = "not-listed"
            #expect(options.target == nil)
            for invalid in [PlacementPreview(active: false, machines: [own, other]),
                            PlacementPreview(active: true, machines: [own]), PlacementPreview(active: true)] {
                #expect(ContinueWithOptions(session: session, preview: invalid).machines.isEmpty)
            }
            #expect(ContinueWithOptions(session: session, preview: nil).machines.isEmpty)
            session.branch = nil
            #expect(ContinueWithOptions(session: session, preview: preview).machines.isEmpty)
            session.branch = "work/continue"; session.isolated = false
            #expect(ContinueWithOptions(session: session, preview: preview).machines.isEmpty)
            session.isolated = true; session.host = other
            #expect(ContinueWithOptions(session: session, preview: preview).machines.isEmpty)
        }

        @Test func moveRequestUsesOnlyExplicitRunOverridesAndChosenTarget() throws {
            let actions = ComposeActions(provider: .codex)
            let request = ContinueWithOptions.moveRequest(target: other, choice: actions.replaceRequest)
            #expect(request.target.instanceId == "linux")
            #expect(request.agentProvider == .codex)
            #expect(request.model == nil && request.effort == nil)
            #expect(request.handoffMode == .resume)
            actions.model = "gpt-6.2-sol"; actions.effort = "high"; actions.handoff = .summarize
            let explicit = ContinueWithOptions.moveRequest(target: other, choice: actions.replaceRequest)
            #expect(explicit.model == "gpt-6.2-sol" && explicit.effort == "high")
            #expect(explicit.handoffMode == .summarize)
            actions.provider = .claude
            #expect(actions.model == "default" && actions.effort == "default")
        }

        @Test func moveOutcomeCombinesHeldAndArchiveWarningAndReplaceNotes() throws {
            #expect(ContinueWithCopy.moveNote(.init(held: true, archived: true), machine: "Linux")
                == .info(L.t("experiment_move_held", "Linux")))
            let partial = ContinueWithCopy.moveNote(.init(held: true, archived: false), machine: "Linux")
            #expect(partial?.tone == .warning)
            #expect(partial?.text == L.t("experiment_move_held", "Linux") + "\n" + L.t("experiment_move_not_archived", "Linux"))
            #expect(ContinueWithCopy.moveNote(.init(archived: true), machine: "Linux") == nil)
            var session = PreviewData.session()
            #expect(ContinueWithCopy.replaceNote(session) == nil)
            session.providerHandoff = .init(id: "h", phase: .init(value1: .pending), sourceProvider: .claude,
                targetProvider: .codex, gaps: ["attachments"], omitted: 0)
            #expect(ContinueWithCopy.replaceNote(session) == .info(L.t("handoff_waiting")))
            session.providerHandoff?.phase = .init(value1: .observed)
            #expect(ContinueWithCopy.replaceNote(session) == .info(L.t("handoff_partial")))
            session.providerHandoff?.gaps = []
            #expect(ContinueWithCopy.replaceNote(session) == nil)
        }

        @Test func moveAndReplaceFailureCopyPreservesStableCodes() {
            let cases: [(String, String)] = [
                ("move_target_unknown", L.t("experiment_move_unknown", "Linux")),
                ("handoff_push_failed", L.t("experiment_move_push_failed", "reason")),
                ("handoff_commit_failed", L.t("experiment_move_push_failed", "reason")),
                ("move_merging", L.t("experiment_move_merging")),
                ("move_no_branch", L.t("experiment_move_no_branch")),
                ("move_unsupported_kind", L.t("experiment_move_unsupported")),
                ("handoff_in_progress", L.t("experiment_move_in_progress")),
                ("in_progress", L.t("experiment_move_in_progress")),
                ("move_project_missing_here", L.t("experiment_move_project_missing_here")),
                ("remote_project_unknown", L.t("newtask_runon_project_unknown")),
                ("remote_target_unavailable", L.t("newtask_runon_unavailable", "Linux")),
                ("remote_rejected", L.t("newtask_runon_rejected", "Linux", "reason")),
                ("future_code", L.t("experiment_action_failed")),
            ]
            for (code, expected) in cases {
                for error in [ShepherdError.conflict(code: code, message: "reason"), .upstreamFailure(code: code, message: "reason")] {
                    #expect(ContinueWithCopy.moveFailure(error, machine: "Linux") == expected)
                }
            }
            #expect(ContinueWithCopy.moveFailure(ShepherdError.notFound, machine: "Linux") == L.t("experiment_action_failed"))
            #expect(ContinueWithCopy.moveFailure(ShepherdError.transport("lost"), machine: "Linux") == L.t("newtask_runon_unknown", "Linux"))
            #expect(ContinueWithCopy.replaceFailure(ShepherdError.conflict(code: "handoff_busy", message: "wait")) == L.t("handoff_failed"))
            #expect(ContinueWithCopy.replaceFailure(ShepherdError.notFound) == L.t("experiment_action_failed"))
            #expect(ContinueWithCopy.isUncertain(ShepherdError.upstreamFailure(code: "move_target_unknown", message: "504")))
            #expect(ContinueWithCopy.isUncertain(ShepherdError.transport("lost")))
            #expect(!ContinueWithCopy.isUncertain(ShepherdError.conflict(code: "move_merging", message: "409")))
        }
    }
}
