import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Filtering and server-qualified identity shared by the active band and Done history.
@MainActor
enum IOSEpicOutcomeScope {
    struct Row: Identifiable {
        let owner: AppModel
        let model: CompletedEpicsModel
        let epic: CompletedEpic
        var id: String { "\(ObjectIdentifier(owner))|\(CompletedEpicsBand.key(epic))" }
    }

    static func filtered(_ epics: [CompletedEpic], repos: Set<String>) -> [CompletedEpic] {
        epics.filter { repos.isEmpty || repos.contains($0.repoPath) }
    }

    static func rows(_ owners: [AppModel], repos: Set<String>, history: Bool = false) -> [Row] {
        owners.flatMap { owner -> [Row] in
            guard let model = owner.extension(CompletedEpicsModel.self) else { return [] }
            return filtered(history ? model.history ?? [] : model.succeededEpics, repos: repos)
                .map { Row(owner: owner, model: model, epic: $0) }
        }.sorted { EpicOutcomeRow.successTime($0.epic) > EpicOutcomeRow.successTime($1.epic) }
    }

    static func canWrite(_ owner: AppModel) -> Bool {
        owner.store != nil && owner.allowsTerminalInput && owner.liveRequestAudit == nil
    }
}

struct IOSSucceededEpicsSection: View {
    let owners: [AppModel]
    let repos: Set<String>
    let now: Int
    @State private var collapsed = false

    var body: some View {
        let rows = IOSEpicOutcomeScope.rows(owners, repos: repos)
        if !rows.isEmpty {
            IOSSucceededEpicsHeader(count: rows.count, collapsed: $collapsed)
                .modifier(IOSEpicOutcomeListRow())
            if !collapsed {
                ForEach(rows) { row in
                    IOSEpicOwnedOutcomeRow(source: row, connectedCount: owners.count, now: now)
                        .modifier(IOSEpicOutcomeListRow())
                }
            }
        }
    }
}

/// The Done → Epics content, merged across servers. Each server reports/retries its own read;
/// a failed server never hides another server's loaded history.
struct IOSEpicHistoryView: View {
    let owners: [AppModel]
    let repos: Set<String>
    let now: Int

    var body: some View {
        let rows = IOSEpicOutcomeScope.rows(owners, repos: repos, history: true)
        let models = owners.compactMap { $0.extension(CompletedEpicsModel.self) }
        Section {
            ForEach(owners, id: \.activeProfile?.id) { owner in
                if let model = owner.extension(CompletedEpicsModel.self),
                   model.historyFailed || model.historyLoading || model.history == nil {
                    IOSEpicHistoryStatus(model: model, serverName: hint(owner))
                        .modifier(IOSEpicOutcomeListRow())
                }
            }
            if rows.isEmpty, models.allSatisfy({ $0.history != nil && !$0.historyLoading && !$0.historyFailed }) {
                Text(verbatim: L.t("epic_history_empty")).sessionFont().foregroundStyle(SessionListStyle.muted)
                    .modifier(IOSEpicOutcomeListRow())
            }
            ForEach(rows) { row in
                IOSEpicOwnedOutcomeRow(source: row, connectedCount: owners.count, now: now, history: true)
                    .modifier(IOSEpicOutcomeListRow())
            }
        }
        .task(id: models.map(ObjectIdentifier.init)) { await load(models) }
        .onChange(of: models.map(\.historyRevision)) { _, _ in
            Task { await load(models.filter { $0.history == nil }) }
        }
    }

    private func load(_ models: [CompletedEpicsModel]) async {
        await withTaskGroup(of: Void.self) { group in
            for model in models { group.addTask { await model.loadHistory() } }
        }
    }

    private func hint(_ owner: AppModel) -> String? {
        owner.activeProfile.flatMap { IOSMergedSessionPresentation.serverHint($0, connectedCount: owners.count) }
    }
}

private struct IOSEpicHistoryStatus: View {
    let model: CompletedEpicsModel
    let serverName: String?
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if model.historyFailed {
                VStack(alignment: .leading, spacing: 6) {
                    if let serverName { IOSServerHint(name: serverName) }
                    Text(verbatim: L.t("epic_history_failed")).sessionFont().foregroundStyle(SessionListStyle.warn)
                    Button(L.t("common_retry")) { Task { await model.loadHistory() } }
                        .frame(minHeight: 44)
                }
            } else if model.historyLoading || model.history == nil {
                VStack(alignment: .leading, spacing: 6) {
                    if let serverName { IOSServerHint(name: serverName) }
                    ProgressView(L.t("common_loading"))
                }
            }
        }
    }
}

private struct IOSEpicOwnedOutcomeRow: View {
    let source: IOSEpicOutcomeScope.Row
    let connectedCount: Int
    let now: Int
    var history = false
    var body: some View {
        let key = CompletedEpicsBand.key(source.epic)
        IOSEpicOutcomeRowView(row: EpicOutcomeRow(source.epic, now: now),
            serverName: source.owner.activeProfile.flatMap {
                IOSMergedSessionPresentation.serverHint($0, connectedCount: connectedCount)
            }, history: history, canAct: IOSEpicOutcomeScope.canWrite(source.owner),
            busy: source.model.acknowledging.contains(key), failed: source.model.acknowledgeFailed.contains(key),
            confirm: {
                guard IOSEpicOutcomeScope.canWrite(source.owner) else { return }
                source.model.acknowledge(source.epic)
            })
    }
}

private struct IOSEpicOutcomeListRow: ViewModifier {
    func body(content: Content) -> some View {
        content.listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
            .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
    }
}
