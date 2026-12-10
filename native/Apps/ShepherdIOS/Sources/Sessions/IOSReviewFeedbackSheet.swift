import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Detail entry point for both local and mirrored sessions. Cards already use a single
/// navigation button, so their additive readout opens detail rather than nesting a button.
struct IOSReviewFeedbackEntry: View {
    let session: Session
    @Environment(AppModel.self) private var app
    @State private var presented = false

    var body: some View {
        if let model = app.extension(ReviewFeedbackModel.self), !model.items(for: session.id, host: session.host?.instanceId).isEmpty {
            Button { presented = true } label: {
                Label(IOSReviewFeedback.countLabel(model.items(for: session.id, host: session.host?.instanceId).count), systemImage: "text.bubble")
                    .sessionFont(label: true).frame(minHeight: 44)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal)
            }
            .foregroundStyle(SessionListStyle.amber)
            .accessibilityIdentifier("review-feedback-open")
            .sheet(isPresented: $presented) {
                IOSReviewFeedbackSheet(session: session, model: model)
            }
        }
    }
}

struct IOSReviewFeedbackSheet: View {
    let session: Session
    let model: ReviewFeedbackModel
    @Environment(AppModel.self) private var app
    @Environment(\.dismiss) private var dismiss
    @State private var selection = IOSReviewFeedback.Selection()
    @State private var command = IOSReviewFeedbackCommand()

    private var items: [ReviewFeedbackItem] { model.items(for: session.id, host: session.host?.instanceId) }
    private var ids: [String] { selection.ids(in: items) }
    private var canWrite: Bool {
        app.extension(ReviewFeedbackModel.self) === model && app.store != nil
            && app.allowsTerminalInput && app.liveRequestAudit == nil
            && IOSReviewFeedback.matchesOwner(session, current: app.store?.visibleSession(id: session.id))
    }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(L.t("reviewfeedback_intro"))
                    if model.autoPaused(for: session.id, host: session.host?.instanceId) {
                        Text(L.t("reviewfeedback_paused_note")).foregroundStyle(SessionListStyle.amber)
                    }
                    if let git = MergeInputs.git(app)[session.id], let url = IOSPulseActions.safeRunURL(git.url) {
                        Link(git.number.map { "PR #\($0)" } ?? L.t("reviewfeedback_kind_review"), destination: url)
                    }
                }
                Section {
                    ForEach(items, id: \.id) { item in
                        VStack(alignment: .leading, spacing: 8) {
                            Toggle(isOn: Binding(get: { selection.contains(item.id) },
                                set: { selection.set(item.id, selected: $0) })) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack {
                                        Text(verbatim: "@" + item.author).fontWeight(.semibold)
                                        if item.isBot { Text(L.t("reviewfeedback_bot")).font(.caption).foregroundStyle(.secondary) }
                                    }
                                    let location = IOSReviewFeedback.whereLabel(item)
                                    Text(verbatim: location.text)
                                        .font(location.mono ? .system(.caption, design: .monospaced) : .caption)
                                        .foregroundStyle(.secondary)
                                    Text(Date(timeIntervalSince1970: item.createdAt / 1_000), style: .relative)
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }.disabled(command.busy || !canWrite)
                            Text(IOSReviewFeedback.body(item.body)).textSelection(.enabled)
                        }.padding(.vertical, 4)
                    }
                }
                if let error = command.error {
                    Section { Text(verbatim: error).foregroundStyle(SessionListStyle.red).accessibilityAddTraits(.updatesFrequently) }
                }
                if canWrite {
                    Section {
                        Button(L.t("reviewfeedback_send")) { run(send: true) }
                            .accessibilityIdentifier("review-feedback-send")
                        Button(L.t("reviewfeedback_dismiss")) { run(send: false) }
                            .accessibilityIdentifier("review-feedback-dismiss")
                    }.disabled(command.busy || ids.isEmpty)
                }
                if command.busy { ProgressView() }
            }
            .scrollContentBackground(.hidden).background(SessionListStyle.background)
            .navigationTitle(L.t("reviewfeedback_title")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) {
                Button(L.t("common_close")) { dismiss() }
            } }
        }
        .tint(SessionListStyle.amber).preferredColorScheme(.dark)
        .onChange(of: items.isEmpty, initial: true) { _, _ in closeIfEmpty() }
        .onChange(of: command.busy) { _, _ in closeIfEmpty() }
        .interactiveDismissDisabled(command.busy)
    }

    private func closeIfEmpty() { if items.isEmpty && !command.busy { dismiss() } }
    private func run(send: Bool) {
        guard let client = app.store?.client else { return }
        let selected = ids
        Task {
            await command.run(ids: selected, canWrite: canWrite) { ids in
                if send { return try await client.sendReviewFeedback(sessionID: session.id, ids: ids) }
                try await client.dismissReviewFeedback(sessionID: session.id, ids: ids)
                return nil
            }
        }
    }
}
