import Foundation
import Testing
import ShepherdKit

@testable import ShepherdAppCore

extension CoreSeamTests {
/// The rules are `layoutEpicFlow` / `firstParallelStage` in ui/src/lib/epic-flow.ts.
struct EpicFlowTests {
    private func numbers(_ flow: EpicFlow) -> [[Int]] { flow.stages.map { $0.children.map(\.number) } }

    @Test func stagesFollowTheLongestBlockerPath() throws {
        let flow = EpicFlow(try EpicFixtures.content111().children)
        #expect(numbers(flow) == [[101], [102, 103], [104, 105, 106, 108, 109, 110], [107]])
        #expect(flow.stage(of: 107) == 4)
        #expect(flow.stage(of: 999) == nil)
        #expect(flow.stages.map(\.parallel) == [false, true, true, false])
        #expect(flow.blockers[107] == [106])
    }

    @Test func firstParallelAndCurrentStageSkipMergedChildren() throws {
        let fresh = EpicFlow(try EpicFixtures.content111().children)
        #expect(fresh.firstParallelStage == 2)
        #expect(fresh.currentStage == 1)
        let later = EpicFlow(try EpicFixtures.content111([101: "merged", 102: "merged", 103: "merged"]).children)
        #expect(later.firstParallelStage == 3)
        #expect(later.currentStage == 3)
        let done = EpicFlow(try EpicFixtures.content111(EpicFixtures.allMerged()).children)
        #expect(done.currentStage == nil)
        #expect(done.firstParallelStage == nil)
    }

    @Test func selfReferencesOutsideEdgesAndDuplicatesAreIgnored() throws {
        let flow = EpicFlow(try EpicFixtures.epic([
            .init(number: 1, blockedBy: [1, 99]),
            .init(number: 2, blockedBy: [1, 1]),
        ]).children)
        #expect(numbers(flow) == [[1], [2]])
        #expect(flow.blockers[1] == [])
        #expect(flow.blockers[2] == [1])
    }

    @Test func aCycleDropsTheEdgeThatClosesIt() throws {
        // Walked in order: #1 visits #2, whose edge back to #1 closes the cycle and is skipped.
        let flow = EpicFlow(try EpicFixtures.epic([
            .init(number: 1, blockedBy: [2]),
            .init(number: 2, blockedBy: [1]),
        ]).children)
        #expect(numbers(flow) == [[2], [1]])
    }

    @Test func withinAStageChildrenFollowTheirBlockersRows() throws {
        let flow = EpicFlow(try EpicFixtures.epic([
            .init(number: 1), .init(number: 2),
            .init(number: 3, blockedBy: [2]), .init(number: 4, blockedBy: [1]),
        ]).children)
        #expect(numbers(flow) == [[1, 2], [4, 3]])
    }

    @Test func noChildrenNoStages() {
        let flow = EpicFlow([])
        #expect(flow.stages.isEmpty)
        #expect(flow.currentStage == nil)
    }

    // #3016: integrated children and their open settles on other machines (#4318).
    private func child(_ extra: String) throws -> EpicChild {
        try JSONDecoder().decode(EpicChild.self, from: Data(#"""
            {"number":201,"title":"T","url":"https://github.com/o/r/issues/201","order":0,"body":"","blockedBy":[],\#
            "state":"merged","sessionId":null,"prNumber":77,"issueClosed":false,"integrationMerged":true,"claimed":true\#(extra)}
            """#.utf8))
    }
    private func git(_ state: String, _ number: Int?) throws -> GitState {
        let pr = number.map(String.init) ?? "null"
        return try JSONDecoder().decode(GitState.self, from: Data(
            #"{"state":"\#(state)","checks":"none","deployConfigured":false,"number":\#(pr)}"#.utf8))
    }
    private let mac = SessionHost(instanceId: "mac-id", name: "MacBook", platform: InstancePlatform(known: .macos))

    @Test func onlyTheMergedPRItsEpicIntegratedCountsAsIntegrated() throws {
        let integrated = try child(#","integratedPrNumber":77"#)
        #expect(IntegratedChildNote.isIntegrated(integrated, git: try git("merged", 77)))
        #expect(!IntegratedChildNote.isIntegrated(integrated, git: try git("open", 77)))
        #expect(!IntegratedChildNote.isIntegrated(integrated, git: try git("merged", 78)))
        #expect(!IntegratedChildNote.isIntegrated(integrated, git: nil))
        // Recorded without a PR, or an older server that never sends the field.
        #expect(!IntegratedChildNote.isIntegrated(try child(#","integratedPrNumber":null"#), git: try git("merged", 77)))
        #expect(!IntegratedChildNote.isIntegrated(try child(""), git: try git("merged", 77)))
        #expect(!IntegratedChildNote.isIntegrated(nil, git: try git("merged", 77)))
    }

    @Test func everyReasonReadsWithItsMachineAndAnUnknownOneAsInProgress() throws {
        let local = IntegratedChildNote(parentIssueNumber: 200, host: nil, settle: nil)
        #expect(local.label == L.t("integrated_chip", "200"))
        #expect(local.tone == .quiet)
        #expect(local.explanation.summary == L.t("integrated_tip_summary_local"))
        #expect(local.explanation.sections.map(\.text) == [L.t("integrated_local_happens"), L.t("integrated_local_todo")])
        let warns: Set<String> = ["held", "not_merged_there", "rejected", "unsupported"]
        for reason in ["requested", "offline", "busy", "held", "not_merged_there", "rejected", "unsupported", "failed"] {
            let note = IntegratedChildNote(parentIssueNumber: 200, host: mac,
                settle: RemoteSettleReason(known: try #require(RemoteSettleReasonKnown(rawValue: reason))))
            #expect(note.tone == (warns.contains(reason) ? .warn : .quiet), "\(reason)")
            #expect(note.label.contains("MacBook"))
            #expect(note.explanation.title == L.t("integrated_tip_title", "200"))
            #expect(note.explanation.sections.count == 2)
            #expect(!note.explanation.sections.contains { $0.text.isEmpty || $0.text.hasPrefix("integrated_") }, "\(reason)")
        }
        let unknown = IntegratedChildNote(parentIssueNumber: 200, host: mac, settle: RemoteSettleReason(unknown: "teleported"))
        let requested = IntegratedChildNote(parentIssueNumber: 200, host: mac, settle: RemoteSettleReason(known: .requested))
        #expect(unknown.label == requested.label)
        #expect(unknown.explanation == requested.explanation)
        #expect(unknown.tone == .quiet)
        // Nothing known to be open on the machine still names it, as an ongoing settle.
        #expect(IntegratedChildNote(parentIssueNumber: 200, host: mac, settle: nil).label == requested.label)
    }

    @Test func drainSettlesListOncePerSessionAndFillInWhatGroupingLacks() throws {
        func drain(_ repo: String, _ settles: String?) throws -> DrainStatus {
            let field = settles.map { #","remoteSettle":\#($0)"# } ?? ""
            return try JSONDecoder().decode(DrainStatus.self, from: Data(#"""
                {"repoPath":"\#(repo)","enabled":true,"paused":false,"reason":null,"detail":null,"queued":0,\#
                "inFlight":0,"max":1,"epicParent":null\#(field)}
                """#.utf8))
        }
        let open = #"{"issueNumber":201,"parentIssueNumber":200,"host":{"instanceId":"mac-id","name":"MacBook","platform":"macos"},"sessionId":"m1","reason":"busy"}"#
        let settles = PendingSettle.all([try drain("/repos/app", "[\(open)]"), try drain("/repos/other", "[\(open)]"),
            try drain("/repos/old", nil)])
        #expect(settles.count == 1)
        let settle = try #require(settles.first)
        #expect(settle.repoPath == "/repos/app")
        #expect(settle.id == PendingSettle.key(instance: "mac-id", session: "m1"))
        #expect(settle.note.settle?.known == .busy)
        #expect(settle.accessibilityLabel == L.t("integrated_pending_row_aria", "201", "MacBook"))
        // An older server's drain without the field lists nothing.
        #expect(PendingSettle.all([try drain("/repos/old", nil)]).isEmpty)

        let grouped = IntegratedChildNote(parentIssueNumber: 300, host: mac, settle: nil)
        #expect(PendingSettle.note(grouped, open: nil) == grouped)
        #expect(PendingSettle.note(nil, open: settle) == settle.note)
        let filled = PendingSettle.note(grouped, open: settle)
        #expect(filled?.parentIssueNumber == 300)
        #expect(filled?.settle?.known == .busy)
    }
}
}
