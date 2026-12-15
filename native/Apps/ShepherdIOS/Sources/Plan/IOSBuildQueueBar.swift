import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSBuildQueueBar: View {
    let app: AppModel
    let store: SessionStore
    let session: Session
    let model: MergeModel

    private var writable: Bool {
        app.allowsTerminalInput && app.store === store && app.liveRequestAudit == nil
            && store.planAvailable(session, queue: true) && session.status.known != .archived
    }

    var body: some View {
        switch model.queueState(id: session.id) {
        case .unloaded: EmptyView()
        case .failed:
            Text(verbatim: L.t("native_merge_load_failed")).sessionFont(label: true)
                .foregroundStyle(SessionListStyle.muted).padding(8)
        case .loaded(let queue):
            IOSBuildQueuePanel(presentation: .init(queue: queue, status: session.status.rawValue,
                planning: session.planPhase?.rawValue == "planning",
                reviewBlocked: MergeInputs.planReviewBlocked(app, session.id),
                reviewing: app.extension(PlanModel.self)?.reviewing.contains(session.id) == true,
                ended: session.status.known == .archived || MergeInputs.terminalEnded(app, session.id),
                allowsInput: writable, busy: model.busy),
                error: model.error, app: app,
                write: { edit in
                    guard writable else { return }
                    model.editQueue(id: session.id, edit: edit) { body in
                        try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                            try await store.client.putBuildQueue(id: session.id, body: body)
                        }
                    }
                }, approve: {
                    guard writable else { return }
                    model.approveQueue(id: session.id) {
                        try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                            try await store.client.approveBuildQueue(id: session.id)
                        }
                    }
                }, start: {
                    guard writable else { return }
                    model.perform {
                        try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                            try await store.client.replySession(id: session.id,
                                text: L.t(MergeRules.startSteerKey(planning: session.planPhase?.rawValue == "planning")))
                        }
                    }
                })
        }
    }
}

/// The same production panel is rendered by fixture tests; only UIKit text fields are substituted.
struct IOSBuildQueuePanel: View {
    let presentation: IOSBuildQueuePresentation
    var error: String? = nil
    var app: AppModel? = nil
    var write: (@escaping (inout [BuildStep]) -> Void) -> Void = { _ in }
    var approve: () -> Void = {}
    var start: () -> Void = {}
    var fixture = false
    @State var phone: IOSBuildQueuePhoneState
    @State private var newTitle = ""
    @State private var newTitleRecording = false

    init(presentation: IOSBuildQueuePresentation, error: String? = nil, app: AppModel? = nil,
         write: @escaping (@escaping (inout [BuildStep]) -> Void) -> Void = { _ in },
         approve: @escaping () -> Void = {}, start: @escaping () -> Void = {},
         fixture: Bool = false, phone: IOSBuildQueuePhoneState? = nil) {
        self.presentation = presentation; self.error = error; self.app = app
        self.write = write; self.approve = approve; self.start = start; self.fixture = fixture
        _phone = State(initialValue: phone ?? .init(sessionID: presentation.queue.sessionId, actionable: presentation.actionable))
    }
    private var p: IOSBuildQueuePresentation { presentation }

    var body: some View {
        if p.visible {
            VStack(alignment: .leading, spacing: 10) {
                header
                if p.busy { note(L.t("buildqueue_sending")) }
                if let error { note(error.isEmpty ? L.t("buildqueue_action_failed") : error, failed: true) }
                if let key = p.reviewKey { note(L.t(key)) }
                if !phone.collapsed {
                    if p.actionable { note(L.t(p.hintKey)) }
                    if !p.allowsInput { note(L.t("native_ios_plan_readonly")) }
                    if fixture { rows } else {
                        ScrollView { rows }.frame(maxHeight: phone.editMode ? 300 : 220)
                    }
                    if p.curatable && !phone.editMode {
                        Button(L.t("buildqueue_edit")) { phone.beginEditing() }
                            .buttonStyle(IOSPlanButtonStyle()).disabled(p.writesDisabled)
                            .accessibilityIdentifier("build-queue-edit")
                    }
                    dock
                }
            }
            .padding(10).sessionFont().foregroundStyle(SessionListStyle.ink)
            .background(SessionListStyle.panel)
            .overlay { Rectangle().stroke(SessionListStyle.line, lineWidth: 1) }
            .accessibilityIdentifier("build-queue-bar")
            .onChange(of: p.queue.sessionId) { _, _ in sync() }
            .onChange(of: p.actionable) { _, _ in sync() }
            .onChange(of: p.queue.approved) { _, _ in sync() }
            .onChange(of: p.curatable) { _, value in if !value { phone.finishEditing() } }
        }
    }
    private var header: some View {
        Button { phone.toggle() } label: {
            VStack(alignment: .leading, spacing: 6) {
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 6) { heading; meter; chip }
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) { heading; meter }
                        chip
                    }
                }
                if phone.collapsed, let step = IOSBuildQueuePresentation.focusStep(p.queue) {
                    Text(verbatim: step.title).lineLimit(1).foregroundStyle(SessionListStyle.muted)
                }
            }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L.t(phone.collapsed ? "buildqueue_expand_aria" : "buildqueue_collapse_aria"))
        .accessibilityValue([L.t("buildqueue_panel_title"),
            L.t("buildqueue_progress_aria", String(MergeRules.resolved(p.queue)), String(p.queue.steps.count)),
            p.chip, phone.collapsed ? IOSBuildQueuePresentation.focusStep(p.queue)?.title : nil].compactMap { $0 }.joined(separator: ", "))
        .accessibilityIdentifier("build-queue-toggle")
    }
    private var heading: some View {
        HStack(spacing: 5) {
            Image(systemName: phone.collapsed ? "chevron.right" : "chevron.down")
            Text(verbatim: L.t("buildqueue_panel_title")).sessionFont(label: true, weight: .semibold).fixedSize()
        }
    }
    private var meter: some View {
        HStack(spacing: 4) {
            ZStack(alignment: .leading) {
                Rectangle().fill(SessionListStyle.brightLine)
                Rectangle().fill(SessionListStyle.amber)
                    .frame(width: 28 * CGFloat(MergeRules.resolved(p.queue)) / CGFloat(max(1, p.queue.steps.count)))
            }.frame(width: 28, height: 3)
            Text(verbatim: "\(MergeRules.resolved(p.queue))/\(p.queue.steps.count)").monospacedDigit().sessionFont(label: true)
        }.accessibilityHidden(true)
    }
    @ViewBuilder private var chip: some View {
        if let chip = p.chip {
            Text(verbatim: chip).sessionFont(label: true)
                .foregroundStyle(!p.queue.approved ? SessionListStyle.amber : SessionListStyle.muted)
                .padding(.horizontal, 5).padding(.vertical, 3)
                .background(SessionListStyle.background, in: RoundedRectangle(cornerRadius: 6))
        }
    }
    private var rows: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(p.queue.steps.enumerated()), id: \.element.id) { index, step in
                if phone.editMode && p.curatable {
                    IOSBuildQueueStepEditor(step: step, number: index + 1, app: app, fixture: fixture,
                        save: { title, detail in
                            write { rows in
                                guard let i = rows.firstIndex(where: { $0.id == step.id }) else { return }
                                rows[i].title = title; rows[i].detail = detail
                            }
                        }, move: { move(step.id, by: $0) }, remove: {
                            write { $0.removeAll { $0.id == step.id } }
                        }, first: index == 0, last: index == p.queue.steps.count - 1)
                        .disabled(p.writesDisabled)
                } else { readRow(step, number: index + 1) }
            }
            if phone.editMode && p.curatable {
                IOSBuildQueueField(text: $newTitle, label: L.t("buildqueue_new_step"), app: app, fixture: fixture, recording: $newTitleRecording)
                Button(L.t("buildqueue_add_step")) {
                    let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                    guard IOSBuildQueuePresentation.valid(title: title, detail: ""), !p.writesDisabled else { return }
                    write { rows in
                        guard rows.count < 100 else { return }
                        rows.append(.init(id: UUID().uuidString, title: title, detail: "", status: .init(known: .pending), position: rows.count))
                    }
                    newTitle = ""
                }.buttonStyle(IOSPlanButtonStyle())
                    .disabled(p.writesDisabled || newTitleRecording || !IOSBuildQueuePresentation.valid(title: newTitle, detail: "") || p.queue.steps.count >= 100)
                    .accessibilityIdentifier("build-queue-add")
            }
        }.disabled(p.writesDisabled && phone.editMode)
    }
    private func readRow(_ step: BuildStep, number: Int) -> some View {
        HStack(alignment: .top, spacing: 8) {
            Text(verbatim: "\(number)").foregroundStyle(SessionListStyle.muted).monospacedDigit()
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: step.title)
                if step.status.known != .pending {
                    Text(verbatim: statusLabel(step)).sessionFont(label: true)
                        .foregroundStyle(step.status.known == .active ? SessionListStyle.amber : SessionListStyle.muted)
                }
                if !step.detail.isEmpty { Text(verbatim: step.detail).foregroundStyle(SessionListStyle.muted) }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
    @ViewBuilder private var dock: some View {
        switch phone.dock(actionable: p.actionable, allowsWrites: p.allowsInput) {
        case .done:
            Button(L.t("buildqueue_edit_done")) { phone.finishEditing() }
                .buttonStyle(IOSPlanButtonStyle()).disabled(p.writesDisabled)
                .accessibilityIdentifier("build-queue-done")
        case .action:
            Button(L.t(p.actionKey)) {
                guard !p.writesDisabled else { return }
                if p.canApprove { approve() } else if p.canStart { start() }
            }.buttonStyle(IOSPlanButtonStyle()).disabled(p.writesDisabled)
                .accessibilityIdentifier("build-queue-approve")
        case .none: EmptyView()
        }
    }
    private func note(_ text: String, failed: Bool = false) -> some View {
        Text(verbatim: text).sessionFont(label: true)
            .foregroundStyle(failed ? SessionListStyle.red : SessionListStyle.muted)
            .fixedSize(horizontal: false, vertical: true)
    }
    private func statusLabel(_ step: BuildStep) -> String {
        switch step.status.known {
        case .active: L.t("buildqueue_status_active")
        case .done: L.t("buildqueue_status_done")
        case .skipped: L.t("buildqueue_status_skipped")
        default: step.status.rawValue
        }
    }
    private func sync() {
        phone.sync(sessionID: p.queue.sessionId, actionable: p.actionable, approved: p.queue.approved)
        if !p.curatable { phone.finishEditing() }
    }
    private func move(_ id: String, by offset: Int) {
        write { rows in
            guard let i = rows.firstIndex(where: { $0.id == id }), rows.indices.contains(i + offset) else { return }
            rows.swapAt(i, i + offset)
        }
    }
}
