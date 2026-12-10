import XCTest
import SwiftUI
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
final class IOSBuildQueueTests: XCTestCase {
    private func queue(approved: Bool = false) -> BuildQueue {
        .init(sessionId: "phone", steps: [
            .init(id: "one", title: "Wire the phone panel", detail: "Reuse the shared queue model.", status: .init(known: .pending), position: 0),
            .init(id: "two", title: "Check thumb targets", detail: "Review at larger text sizes.", status: .init(known: .pending), position: 1),
        ], approved: approved)
    }

    func testFocusPrefersActiveThenPendingAndEmptyQueuesHide() {
        var q = queue()
        XCTAssertEqual(IOSBuildQueuePresentation.focusStep(q)?.id, "one")
        q.steps[1].status = .init(known: .active)
        XCTAssertEqual(IOSBuildQueuePresentation.focusStep(q)?.id, "two")
        q.steps[0].status = .init(known: .skipped)
        q.steps[1].status = .init(known: .done)
        XCTAssertNil(IOSBuildQueuePresentation.focusStep(q))
        q.steps = []
        XCTAssertFalse(IOSBuildQueuePresentation(queue: q).visible)
    }

    func testCollapseDefaultsAndOverridesResetWithSessionOrActionability() {
        var state = IOSBuildQueuePhoneState(sessionID: "a", actionable: false)
        XCTAssertTrue(state.collapsed)
        state.toggle()
        XCTAssertFalse(state.collapsed)
        state.sync(sessionID: "a", actionable: true, approved: false)
        XCTAssertFalse(state.collapsed)
        state.toggle()
        XCTAssertTrue(state.collapsed)
        state.sync(sessionID: "a", actionable: false, approved: false)
        XCTAssertTrue(state.collapsed)
        state.toggle()
        state.sync(sessionID: "b", actionable: false, approved: false)
        XCTAssertTrue(state.collapsed)
    }

    func testEditingDocksDoneAndEndsOnApprovalCollapseOrSessionChange() {
        var state = IOSBuildQueuePhoneState(sessionID: "a", actionable: true)
        state.beginEditing()
        XCTAssertEqual(state.dock(actionable: true, allowsWrites: true), .done)
        XCTAssertFalse(state.collapsed)
        state.sync(sessionID: "a", actionable: false, approved: true)
        XCTAssertFalse(state.editMode)
        state.beginEditing()
        state.toggle()
        XCTAssertFalse(state.editMode)
        state.beginEditing()
        state.sync(sessionID: "b", actionable: true, approved: false)
        XCTAssertFalse(state.editMode)
        state.beginEditing()
        state.finishEditing()
        XCTAssertEqual(state.dock(actionable: true, allowsWrites: true), .action)
        XCTAssertEqual(state.dock(actionable: true, allowsWrites: false), .none)
    }

    func testReadOnlyReviewAndUnknownStatusesPreventWrites() {
        let q = queue()
        XCTAssertFalse(IOSBuildQueuePresentation(queue: q, allowsInput: false).curatable)
        XCTAssertFalse(IOSBuildQueuePresentation(queue: q, allowsInput: false).actionable)
        let review = IOSBuildQueuePresentation(queue: q, planning: true, reviewBlocked: true)
        XCTAssertFalse(review.actionable)
        XCTAssertNotNil(review.reviewKey)
        XCTAssertTrue(IOSBuildQueuePresentation(queue: q, busy: true).writesDisabled)
        var unknown = q
        unknown.steps[0].status = .init(unknown: "future")
        XCTAssertTrue(IOSBuildQueuePresentation(queue: unknown).writesDisabled)
        XCTAssertFalse(IOSBuildQueuePresentation(queue: q, ended: true).actionable)
        XCTAssertTrue(IOSBuildQueuePresentation(queue: queue(approved: true)).canStart)
    }

    func testApprovalUsesSharedBusyGuardAndPublishesResponse() async {
        var snapshot = MergeSnapshot()
        snapshot.queues = ["phone": queue()]
        let recorder = IOSBuildQueueSnapshotRecorder(snapshot: snapshot)
        let model = MergeModel(reads: .init(snapshot: { await recorder.snapshot }))
        await model.refresh()
        var calls = 0
        var resume: CheckedContinuation<BuildQueue, Never>?
        let send: @MainActor () async throws -> BuildQueue = {
            calls += 1
            let approved = await withCheckedContinuation { resume = $0 }
            recorder.snapshot.queues["phone"] = approved
            return approved
        }
        model.approveQueue(id: "phone", send: send)
        model.approveQueue(id: "phone", send: send)
        XCTAssertTrue(model.busy)
        let deadline = ContinuousClock.now + .seconds(15)
        while resume == nil, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertEqual(calls, 1)
        XCTAssertNotNil(resume)
        resume?.resume(returning: queue(approved: true))
        while model.busy, ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertFalse(model.busy)
        XCTAssertTrue(model.queueState(id: "phone").queue?.approved == true)
        model.teardown()
    }
    func testPlanningHintsAndResolvedQueuesDoNotOfferStart() {
        let planning = IOSBuildQueuePresentation(queue: queue(), planning: true)
        XCTAssertEqual(L.t(planning.actionKey), L.t("buildqueue_approve_plan"))
        XCTAssertEqual(L.t(planning.hintKey), L.t("buildqueue_approve_plan_hint"))
        let start = IOSBuildQueuePresentation(queue: queue(approved: true), planning: true)
        XCTAssertTrue(start.canStart)
        XCTAssertEqual(L.t(start.hintKey), L.t("buildqueue_start_plan_hint"))
        var resolved = queue(approved: true)
        resolved.steps[0].status = .init(known: .done)
        resolved.steps[1].status = .init(known: .skipped)
        XCTAssertFalse(IOSBuildQueuePresentation(queue: resolved).actionable)
        XCTAssertFalse(IOSBuildQueuePresentation(queue: resolved).curatable)
        XCTAssertEqual(L.t("buildqueue_progress_aria", "1", "2").contains("%@"), false)
    }

    func testTitleAndDetailLimits() {
        XCTAssertFalse(IOSBuildQueuePresentation.valid(title: "  ", detail: ""))
        XCTAssertTrue(IOSBuildQueuePresentation.valid(title: "  A step  ", detail: String(repeating: "d", count: 4000)))
        XCTAssertTrue(IOSBuildQueuePresentation.valid(title: String(repeating: "t", count: 200), detail: ""))
        XCTAssertFalse(IOSBuildQueuePresentation.valid(title: String(repeating: "t", count: 201), detail: ""))
        XCTAssertFalse(IOSBuildQueuePresentation.valid(title: "Step", detail: String(repeating: "d", count: 4001)))
    }

    func testRenderPhoneFixtures() throws {
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/s/805516606867/scratchpad/img")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        func render(_ name: String, _ panel: IOSBuildQueuePanel, large: Bool = false) throws {
            let renderer = ImageRenderer(content: panel
                .environment(\.dynamicTypeSize, large ? .accessibility2 : .large)
                .frame(width: 390).padding(.vertical, 12).background(SessionListStyle.background)
                .environment(\.locale, Locale(identifier: "en")))
            renderer.scale = 2
            try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent(name + ".png"))
        }
        var running = queue(approved: true)
        running.steps[0].status = .init(known: .active)
        try render("build-queue-collapsed", .init(presentation: .init(queue: running, status: "running"), fixture: true))
        try render("build-queue-awaiting", .init(presentation: .init(queue: queue()), fixture: true))
        try render("build-queue-readonly", .init(presentation: .init(queue: queue(), allowsInput: false), fixture: true,
            phone: .init(sessionID: "phone", actionable: true)))
        try render("build-queue-reviewing", .init(presentation: .init(queue: queue(), planning: true, reviewBlocked: true, reviewing: true), fixture: true,
            phone: .init(sessionID: "phone", actionable: true)))
        try render("build-queue-awaiting-large", .init(presentation: .init(queue: queue()), fixture: true), large: true)
        var editing = IOSBuildQueuePhoneState(sessionID: "phone", actionable: true)
        editing.beginEditing()
        try render("build-queue-edit", .init(presentation: .init(queue: queue()), fixture: true, phone: editing))
    }

}

@MainActor
private final class IOSBuildQueueSnapshotRecorder {
    var snapshot: MergeSnapshot
    init(snapshot: MergeSnapshot) { self.snapshot = snapshot }
}
