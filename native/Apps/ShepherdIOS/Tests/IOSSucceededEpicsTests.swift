import XCTest
import SwiftUI
import ShepherdKit
import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSSucceededEpicsTests: XCTestCase {
    func testRepoFilterKeepsOnlySelectedPathsAndEmptyMeansAll() throws {
        let a = try epic(repo: "/repos/a")
        let b = try epic(repo: "/repos/b")
        XCTAssertEqual(IOSEpicOutcomeScope.filtered([a, b], repos: []).count, 2)
        XCTAssertEqual(IOSEpicOutcomeScope.filtered([a, b], repos: ["/repos/b"]).map(\.repoPath), ["/repos/b"])
        XCTAssertTrue(IOSEpicOutcomeScope.filtered([a], repos: ["/repos/other"]).isEmpty)
    }

    func testReadOnlyAndConfirmedRowsHideConfirmation() throws {
        let row = EpicOutcomeRow(try epic(), now: 1_800_000_060_000)
        XCTAssertTrue(IOSEpicOutcomeRowView.canConfirm(row, canAct: true))
        XCTAssertFalse(IOSEpicOutcomeRowView.canConfirm(row, canAct: false))
        var confirmed = try epic()
        confirmed.acknowledgedAt = 1_800_000_001_000
        XCTAssertFalse(IOSEpicOutcomeRowView.canConfirm(EpicOutcomeRow(confirmed, now: 1_800_000_060_000), canAct: true))
        XCTAssertFalse(IOSEpicOutcomeRowView.canConfirm(EpicOutcomeRow(try epic(outcome: "closed-unlanded"), now: 1_800_000_060_000), canAct: true))
    }

    func testSuccessPresentationAndMigrationsStaySeparateFromReady() throws {
        var value = try epic(outcome: "incremental")
        value.migrationPaths = ["db/001.sql"]
        let row = EpicOutcomeRow(value, now: 1_800_000_060_000)
        XCTAssertTrue(row.succeeded)
        XCTAssertEqual(row.ackLabel, L.t("succeeded_epics_ack_migrations"))
        XCTAssertNotNil(row.migrationWarning)
        XCTAssertEqual(row.steps.count, 2)
        XCTAssertEqual(EpicOutcomeRow(value, now: 1_800_000_060_000, acknowledging: true).ackLabel, L.t("succeeded_epics_ack_busy"))
        XCTAssertEqual(IOSCompletedEpicTone.border(.quiet), SessionListStyle.line)
    }

    func testRenderOutcomeRow() throws {
        let row = EpicOutcomeRow(try epic(), now: 1_800_000_060_000)
        let closed = EpicOutcomeRow(try epic(outcome: "closed-unlanded"), now: 1_800_000_060_000)
        let content = VStack(alignment: .leading, spacing: 12) {
            IOSSucceededEpicsHeader(count: 1, collapsed: .constant(false))
            IOSEpicOutcomeRowView(row: row, serverName: "Build server", canAct: true, confirm: {})
            IOSEpicOutcomeRowView(row: closed,
                history: true, canAct: false, confirm: {})
        }
        .padding(12).frame(width: 390).background(SessionListStyle.background)
        .environment(\.colorScheme, .dark)
        let renderer = ImageRenderer(content: content)
        renderer.scale = 2
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/s/066485005002/scratchpad", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let png = try XCTUnwrap(renderer.uiImage?.pngData())
        try png.write(to: directory.appendingPathComponent("ios-succeeded-epics.png"))
    }

    private func epic(repo: String = "/repos/shepherd", outcome: String = "landed") throws -> CompletedEpic {
        let json: [String: Any] = [
            "repoPath": repo, "parentIssueNumber": 3856,
            "parentTitle": "Completed epics stay until you confirm them",
            "completedAt": 1_800_000_000_000, "succeededAt": 1_800_000_000_000,
            "outcome": outcome, "landingPrNumber": 3845,
            "landingPrUrl": "https://github.com/acme/shepherd/pull/3845", "landingState": "merged",
            "migrationPaths": [String](), "migrationsAckedAt": NSNull(),
            "landingRebasePauseReason": NSNull(), "landingConflictReworkCount": 0,
            "children": [["number": 3838, "title": "Keep the completed epic", "integrated": true,
                "url": "https://github.com/acme/shepherd/issues/3838", "prNumber": 3845,
                "prUrl": "https://github.com/acme/shepherd/pull/3845", "mergedAt": 1_800_000_000_000]],
        ]
        return try JSONDecoder().decode(CompletedEpic.self, from: JSONSerialization.data(withJSONObject: json))
    }
}
