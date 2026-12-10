import Foundation
import ShepherdAppCore
import ShepherdKit

/// Unpersisted phone disclosure state: new sessions and new actions restore the default.
struct IOSBuildQueuePhoneState {
    enum Dock: Equatable { case none, done, action }
    private var sessionID: String
    private var actionable: Bool
    private var override: Bool?
    private(set) var editMode = false

    init(sessionID: String, actionable: Bool) {
        self.sessionID = sessionID
        self.actionable = actionable
    }
    var collapsed: Bool { !editMode && (override ?? !actionable) }
    mutating func sync(sessionID: String, actionable: Bool, approved: Bool) {
        if self.sessionID != sessionID || self.actionable != actionable { override = nil }
        if self.sessionID != sessionID || approved { editMode = false }
        self.sessionID = sessionID
        self.actionable = actionable
    }
    mutating func toggle() {
        override = !collapsed
        editMode = false
    }
    mutating func beginEditing() { editMode = true }
    mutating func finishEditing() { editMode = false }
    func dock(actionable: Bool, allowsWrites: Bool) -> Dock {
        guard allowsWrites else { return .none }
        return editMode ? .done : actionable ? .action : .none
    }
}

/// iOS-only derivation; shared MergeRules remain the authority for action eligibility.
struct IOSBuildQueuePresentation {
    let queue: BuildQueue
    var status = "idle"
    var planning = false
    var reviewBlocked = false
    var reviewing = false
    var ended = false
    var allowsInput = true
    var busy = false

    var visible: Bool { !queue.steps.isEmpty }
    var writesDisabled: Bool { busy || !allowsInput || queue.steps.contains { $0.status.known == nil } }
    var curatable: Bool { allowsInput && !queue.approved && visible }
    var canApprove: Bool {
        allowsInput && MergeRules.canApprove(queue, status: status, planning: planning, reviewBlocked: reviewBlocked, ended: ended)
    }
    var canStart: Bool {
        allowsInput && MergeRules.canStart(queue, status: status, planning: planning, reviewBlocked: reviewBlocked, ended: ended)
    }
    var actionable: Bool { canApprove || canStart }
    var actionKey: StaticString { canApprove ? (planning ? "buildqueue_approve_plan" : "buildqueue_approve") : "buildqueue_start" }
    var hintKey: StaticString {
        canApprove ? (planning ? "buildqueue_approve_plan_hint" : "buildqueue_awaiting_hint")
            : (planning ? "buildqueue_start_plan_hint" : "buildqueue_start_hint")
    }
    var reviewKey: StaticString? {
        planning && reviewBlocked ? (reviewing ? "buildqueue_plan_reviewing" : "buildqueue_plan_review_hint") : nil
    }
    var chip: String? {
        if queue.approved {
            let approval = L.t(queue.approvalKind == "auto" ? "buildqueue_approval_auto" : "buildqueue_approval_operator")
            let allResolved = MergeRules.resolved(queue) == queue.steps.count
            let started = queue.steps.contains { $0.status.known == .active || $0.status.known == .done }
            let run = L.t(allResolved ? "buildqueue_run_done" : started ? "buildqueue_run_running" : "buildqueue_run_queued")
            return "\(approval) · \(run)"
        }
        return MergeRules.canApprove(queue, status: status, planning: planning, reviewBlocked: reviewBlocked, ended: ended)
            ? L.t("buildqueue_awaiting_chip") : nil
    }
    static func focusStep(_ queue: BuildQueue) -> BuildStep? {
        queue.steps.first { $0.status.known == .active } ?? queue.steps.first { $0.status.known == .pending }
    }
    static func valid(title: String, detail: String) -> Bool {
        let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return !title.isEmpty && title.count <= 200 && detail.count <= 4000
    }
}
