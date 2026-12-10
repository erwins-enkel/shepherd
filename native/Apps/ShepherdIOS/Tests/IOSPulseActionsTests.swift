import XCTest
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSPulseActionsTests: XCTestCase {
    private let now = 1_000_000.0
    private var session: Session { PreviewData.session() }
    private func git(_ jobs: [Components.Schemas.WorkflowJob], checks: ChecksStateKnown = .pending) -> GitState {
        var git = GitState(state: .init(known: .open), checks: .init(known: checks), deployConfigured: false)
        git.jobs = jobs
        return git
    }
    private func job(_ name: String = "verify / tests", elapsed: Int, typical: Int? = 60_000) -> Components.Schemas.WorkflowJob {
        .init(name: name, state: .init(known: .pending), startedAt: Int(now) - elapsed, typicalMs: typical)
    }
    private func steers(_ heads: [String?], kind: String = "ci_fix") -> [Components.Schemas.SteerLogEntry] {
        heads.map { .init(ts: 1, kind: kind, headSha: $0) }
    }
    func testOverdueThresholdIncludesThreeMinuteSlackAndStrictBoundary() {
        XCTAssertEqual(IOSPulseActions.overdueAfterMs(60_000), 240_000)
        XCTAssertEqual(IOSPulseActions.overdueAfterMs(600_000), 900_000)
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git([job(elapsed: 240_000)]), steers: [], nowMs: now))
        XCTAssertNotNil(IOSPulseActions.verdict(session: session, git: git([job(elapsed: 240_001)]), steers: [], nowMs: now))
    }
    func testMostOverrunUsesRatioAndRequiresTypicalAndRunningStart() {
        let jobs = [job("long", elapsed: 950_000, typical: 600_000), job("short", elapsed: 300_000), job("unknown", elapsed: 999_999, typical: nil)]
        guard case .overdue(let focus) = IOSPulseActions.verdict(session: session, git: git(jobs), steers: [], nowMs: now) else { return XCTFail("Expected overdue") }
        XCTAssertEqual(focus.name, "short")
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git([jobs[2]]), steers: [], nowMs: now))
        var queued = jobs[1]; queued.startedAt = nil
        var finished = jobs[1]; finished.state = .init(known: .success)
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git([queued, finished]), steers: [], nowMs: now))
    }
    func testLoopRequiresThreeTrailingFixesOnUnmovedHead() {
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a", "a", "a"])), 3)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a", "a", "b"])), 1)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a", nil, "a"])), 3)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a", "", "a"])), 3)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a", "b", nil])), 2)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers([nil, nil, nil])), 3)
        XCTAssertEqual(IOSPulseActions.trailingCiFixes(steers(["a"]) + steers([nil], kind: "operator") + steers(["a", "a"])), 2)
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git([], checks: .failure), steers: steers(["a", "a"]), nowMs: now))
        guard case .looping(let count) = IOSPulseActions.verdict(session: session, git: git([], checks: .failure), steers: steers(["a", nil, "a"]), nowMs: now) else { return XCTFail("Expected loop") }
        XCTAssertEqual(count, 3)
    }
    func testPrecedenceAndEligibility() {
        let log = steers(["a", "a", "a"]), jobs = [job(elapsed: 300_000)]
        guard case .looping = IOSPulseActions.verdict(session: session, git: git(jobs), steers: log, nowMs: now) else { return XCTFail("Loop must win") }
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git(jobs, checks: .success), steers: log, nowMs: now))
        for status in [SessionStatusKnown.blocked, .archived] {
            var session = session; session.status = .init(known: status)
            XCTAssertNil(IOSPulseActions.verdict(session: session, git: git(jobs), steers: log, nowMs: now))
        }
        var closed = git(jobs); closed.state = .init(known: .closed)
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: closed, steers: log, nowMs: now))
        XCTAssertNil(IOSPulseActions.verdict(session: session, git: git(jobs, checks: .failure), steers: [], nowMs: now))
    }
    func testSafeRunURLsAndWebFormatting() {
        XCTAssertNil(IOSPulseActions.safeRunURL("javascript:alert(1)"))
        XCTAssertNil(IOSPulseActions.safeRunURL("file:///tmp/run"))
        XCTAssertNil(IOSPulseActions.safeRunURL("https:run"))
        XCTAssertEqual(IOSPulseActions.safeRunURL("https://github.com/run")?.host, "github.com")
        XCTAssertEqual(IOSPulseActions.typicalMinutes(59_999), "<1")
        XCTAssertEqual(IOSPulseActions.typicalMinutes(90_000), "~2")
        XCTAssertEqual(IOSPulseActions.tokens(1_200), "1.2k")
        XCTAssertEqual(IOSPulseActions.tokens(3_400_000), "3.4M")
    }
}
