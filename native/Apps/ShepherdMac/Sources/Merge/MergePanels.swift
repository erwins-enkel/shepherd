import ShepherdAppCore
import SwiftUI
import ShepherdKit

struct MergeQueueView: View {
    let app: AppModel
    let session: Session
    let store: SessionStore
    let model: MergeModel
    @State private var title = ""
    private var queue: BuildQueue {
        model.queueState(id: session.id).queue
            ?? BuildQueue(sessionId: session.id, steps: [], approved: false)
    }
    private var planning: Bool { session.planPhase?.rawValue == "planning" }
    private var ended: Bool { session.status.known == .archived || MergeInputs.terminalEnded(app, session.id) }
    var body: some View {
        GroupBox(L.t("native_merge_queue")) {
            VStack(alignment: .leading) {
                if case .failed = model.queueState(id: session.id) {
                    Text(L.t("native_merge_load_failed"))
                } else if !queue.steps.isEmpty {
                    HStack {
                        Text(L.t("buildqueue_progress_aria", String(MergeRules.resolved(queue)), String(queue.steps.count)))
                        Text(L.t(queue.approved ? (queue.approvalKind == "auto" ? "buildqueue_approval_auto" : "buildqueue_approval_operator") : "buildqueue_awaiting_chip"))
                    }
                }
                // Skipped resolves progress but never earns the green done glyph.
                ProgressView(value: Double(MergeRules.resolved(queue)), total: Double(max(1, queue.steps.count)))
                ForEach(queue.steps, id: \.id) { step in
                    HStack {
                        if step.status.known == .active {
                            Text(L.t("buildqueue_status_active")).bold()
                        }
                        Image(systemName: step.status.known == .done ? "checkmark.circle" :
                            step.status.known == .skipped ? "minus.circle" : "circle")
                        MergeStepEditor(step: step) { title, detail in
                            write { steps in
                                guard let index = steps.firstIndex(where: { $0.id == step.id }) else { return }
                                steps[index].title = title; steps[index].detail = detail
                            }
                        }
                        Button { move(step.id, by: -1) } label: { Image(systemName: "arrow.up") }
                            .accessibilityLabel(L.t("native_merge_move_up"))
                        Button { move(step.id, by: 1) } label: { Image(systemName: "arrow.down") }
                            .accessibilityLabel(L.t("native_merge_move_down"))
                        Button(L.t("native_merge_remove")) { write { rows in rows.removeAll { $0.id == step.id } } }
                    }
                }
                TextField(L.t("native_merge_step"), text: $title)
                Button(L.t("native_merge_add")) {
                    write { steps in
                        steps.append(.init(id: UUID().uuidString, title: title.trimmingCharacters(in: .whitespacesAndNewlines),
                            detail: "", status: .init(known: .pending), position: steps.count))
                    }
                    title = ""
                }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || title.count > 200 || queue.steps.count >= 100)
                if MergeRules.canApprove(queue, status: session.status.rawValue, planning: planning,
                    reviewBlocked: MergeInputs.planReviewBlocked(app, session.id), ended: ended) {
                    Button(L.t("native_merge_approve")) {
                        model.approveQueue(id: session.id) {
                            try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                                try await store.client.approveBuildQueue(id: session.id)
                            }
                        }
                    }
                }
                if MergeRules.canStart(queue, status: session.status.rawValue, planning: planning,
                    reviewBlocked: MergeInputs.planReviewBlocked(app, session.id), ended: ended) {
                    Button(L.t("buildqueue_start")) {
                        model.perform {
                            try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                                try await store.client.replySession(id: session.id,
                                    text: L.t(MergeRules.startSteerKey(planning: planning)))
                            }
                        }
                    }
                }
            }.disabled(!store.planAvailable(session, queue: true) || model.busy || model.queueState(id: session.id).queue == nil || queue.steps.contains { $0.status.known == nil })
        }
    }
    private func move(_ id: String, by offset: Int) {
        write { rows in
            guard let index = rows.firstIndex(where: { $0.id == id }), rows.indices.contains(index + offset) else { return }
            rows.swapAt(index, index + offset)
        }
    }
    private func write(_ edit: (inout [BuildStep]) -> Void) {
        model.editQueue(id: session.id, edit: edit) { body in
            try await ShepherdClient.$expectedHost.withValue(session.host?.instanceId) {
                try await store.client.putBuildQueue(id: session.id, body: body)
            }
        }
    }
}
struct MergeStepEditor: View {
    let step: BuildStep
    let save: (String, String) -> Void
    @State private var title = ""
    @State private var detail = ""
    var body: some View {
        VStack {
            TextField(L.t("native_merge_step"), text: $title)
            TextField(L.t("native_merge_step_detail"), text: $detail)
            Button(L.t("common_save")) {
                save(title.trimmingCharacters(in: .whitespacesAndNewlines), detail)
            }.disabled(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || title.count > 200 || detail.count > 4000
                || (title == step.title && detail == step.detail))
        }.onAppear { title = step.title; detail = step.detail }
        .onChange(of: step.title) { title = step.title }
        .onChange(of: step.detail) { detail = step.detail }
    }
}
struct MergeOverviewView: View {
    let app: AppModel
    let store: SessionStore
    let model: MergeModel
    var body: some View {
        MergeOverviewContent(app: app, store: store, model: model)
            .id(app.activationGeneration)
    }
}
private struct MergeOverviewContent: View {
    let app: AppModel
    let store: SessionStore
    let model: MergeModel
    @State private var trainOpen = false
    @State private var base = "main"
    @State private var trainPRs: [MergeReadyPR] = []
    @State private var excluded = 0
    @State private var clearPreview: ClearMergedPreview?
    @State private var clearOpen = false
    @State private var queue: [DrainQueuedItem] = []
    @State private var armed = false
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                Text(L.t("native_merge_overview")).font(.headline)
                if let error = model.error { Text(verbatim: error).foregroundStyle(.red) }
                ForEach(model.snapshot.automation, id: \.repoPath) { state in
                    Text(verbatim: "\(state.repoPath) · \(MergeOverviewCopy.automation(state.state)) · \(state.detail ?? "")")
                }
                ForEach(model.snapshot.drain, id: \.repoPath) { state in
                    HStack {
                        Text(verbatim: "\(state.repoPath) · \(state.inFlight)/\(state.max) · \(state.queued)")
                        if state.paused { Text(verbatim: MergeOverviewCopy.paused(state)).foregroundStyle(.orange) }
                        Button(L.t("native_merge_queue")) {
                            model.perform(commit: { queue = $0 }) { try await store.client.listDrainQueue(repo: state.repoPath) }
                        }
                    }
                }
                ForEach(queue, id: \.number) { row in Text(verbatim: "#\(row.number) \(row.title)") }
                Button(L.t("native_merge_train")) {
                    let prs = MergeRules.ready(store.sessions, git: MergeInputs.git(app),
                        reviewing: Set(store.sessions.filter { MergeInputs.reviewing(app, $0.id) }.map(\.id)))
                    let chosen = MergeRules.train(prs)
                    trainPRs = chosen.prs; excluded = chosen.excluded
                    base = store.sessions.first(where: { $0.id == chosen.prs.first?.id })?.baseBranch ?? "main"
                    armed = false; trainOpen = true
                }
                Button(L.t("clearmerged_title")) {
                    model.perform(commit: { clearPreview = $0; clearOpen = true }) {
                        try await store.client.previewClearMerged()
                    }
                }
                MergeOwedView(model: model, client: store.client)
            }.padding()
        }
        .sheet(isPresented: $trainOpen) {
            VStack(alignment: .leading) {
                Text(L.t("native_merge_train"))
                ForEach(trainPRs) { pr in Text(verbatim: "#\(pr.number) \(pr.title) · \(pr.repo)") }
                Text(L.t("native_merge_excluded", String(excluded)))
                Text(L.t("native_merge_train_warning"))
                TextField(L.t("native_merge_base"), text: $base)
                Button(L.t("common_cancel")) { trainOpen = false }.keyboardShortcut(.cancelAction)
                Button(L.t("native_merge_train")) {
                    guard let repo = trainPRs.first?.repo, armed, !model.busy,
                        !base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                    let request = MergeRules.request(repo: repo, base: base, prs: trainPRs)
                    model.perform { _ = try await store.create(request) }
                    trainOpen = false
                }.disabled(!armed || trainPRs.isEmpty || base.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || model.busy)
            }.padding().task {
                armed = false
                do { try await Task.sleep(for: .milliseconds(350)); armed = true } catch { armed = false }
            }
        }
        .sheet(isPresented: $clearOpen) {
            if let preview = clearPreview {
                VStack(alignment: .leading) {
                    Text(L.t("clearmerged_title"))
                    ForEach(preview.ids, id: \.self) { id in Text(verbatim: id) }
                    if preview.probesUnavailable { Text(L.t("clearmerged_probes_unavailable")) }
                    if preview.leftovers > 0 { Text(L.t("clearmerged_leftovers", String(preview.leftovers))) }
                    Button(L.t("common_cancel")) { clearOpen = false }.keyboardShortcut(.cancelAction)
                    Button(L.t("clearmerged_confirm", String(preview.ids.count)), role: .destructive) {
                        guard !model.busy, !preview.ids.isEmpty else { return }
                        let ids = preview.ids
                        model.perform { _ = try await store.client.clearMergedSessions(body: .init(ids: ids)) }
                        clearOpen = false
                    }.disabled(preview.ids.isEmpty || model.busy)
                }.padding()
            }
        }
    }
}
