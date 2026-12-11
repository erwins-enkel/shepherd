import Foundation
import Testing
import ShepherdKit
@testable import ShepherdAppCore

struct DrainSlotWaitTests {
    static func drain(used: Int, max: Int, standalone: [Int]?) throws -> [DrainStatus] {
        var summary: [String: Any] = ["leadingEpic": 10, "windingDown": [], "next": [11], "after": [],
                                      "slots": ["used": used, "max": max, "holders": []]]
        if let standalone { summary["standaloneNext"] = standalone }
        let status: [String: Any] = ["repoPath": "/r", "enabled": true, "paused": false, "reason": NSNull(),
                                     "detail": NSNull(), "queued": 0, "inFlight": used, "max": max,
                                     "epicParent": 10, "runSummary": summary]
        return try JSONDecoder().decode([DrainStatus].self, from: JSONSerialization.data(withJSONObject: [status]))
    }

    @Test func standaloneIssueWaitsOnlyWhileEverySharedSlotIsTaken() throws {
        let full = try Self.drain(used: 2, max: 2, standalone: [42])
        #expect(DrainSlotWait.waiting(full, repoPath: "/r", issue: 42))
        #expect(!DrainSlotWait.waiting(full, repoPath: "/r", issue: 11))
        #expect(!DrainSlotWait.waiting(full, repoPath: "/other", issue: 42))
        #expect(!DrainSlotWait.waiting(try Self.drain(used: 1, max: 2, standalone: [42]), repoPath: "/r", issue: 42))
    }

    @Test func olderServerWithoutStandaloneNextNeverShowsTheHint() throws {
        #expect(!DrainSlotWait.waiting(try Self.drain(used: 2, max: 2, standalone: nil), repoPath: "/r", issue: 42))
    }
}
