import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSSucceededEpicsHeader: View {
    let count: Int
    @Binding var collapsed: Bool
    @State private var showingHelp = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { collapsed.toggle() } label: {
                HStack(spacing: 8) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                    Text(verbatim: L.t("succeeded_epics_band_title", String(count)).uppercased())
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .sessionFont(label: true, weight: .semibold)
                .foregroundStyle(SessionListStyle.bright).frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain).accessibilityAddTraits(.isHeader)
            .accessibilityValue(collapsed ? L.t("native_ios_group_collapsed") : L.t("native_ios_group_expanded"))
            Text(verbatim: L.t("succeeded_epics_band_summary"))
                .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            Button { showingHelp = true } label: {
                Text(verbatim: L.t("integrated_epics_how")).underline()
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.ink)
                    .frame(minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        }
        .accessibilityIdentifier("herd-succeeded-epics")
        .sheet(isPresented: $showingHelp) { IOSSucceededEpicsHelp() }
    }
}

private struct IOSSucceededEpicsHelp: View {
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    Text(verbatim: L.t("succeeded_epics_help_summary"))
                    section(L.t("succeeded_epics_ack"), L.t("succeeded_epics_help_confirm"))
                    section(L.t("succeeded_epics_help_not_label"), L.t("succeeded_epics_help_not"))
                    section(L.t("succeeded_epics_help_scope_label"), L.t("succeeded_epics_help_scope"))
                }
                .sessionFont().foregroundStyle(SessionListStyle.ink).padding(20)
            }
            .background(SessionListStyle.background)
            .navigationTitle(L.t("succeeded_epics_help_title"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L.t("common_close")) { dismiss() } } }
        }
        .preferredColorScheme(.dark)
    }
    private func section(_ title: String, _ body: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: title).sessionFont(weight: .semibold).foregroundStyle(SessionListStyle.bright)
            Text(verbatim: body)
        }
    }
}

/// Quiet success, separate from the green READY landing card. No dismissal or swipe action.
struct IOSEpicOutcomeRowView: View {
    let row: EpicOutcomeRow
    var serverName: String?
    var history = false
    let canAct: Bool
    var busy = false
    var failed = false
    let confirm: () -> Void
    @State private var expanded = false
    @State private var childrenExpanded = false
    @Environment(\.dynamicTypeSize) private var typeSize

    static func canConfirm(_ row: EpicOutcomeRow, canAct: Bool) -> Bool { canAct && row.canAck }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { expanded.toggle() } label: {
                VStack(alignment: .leading, spacing: 7) {
                    HStack(spacing: 6) {
                        Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        Text(verbatim: row.identity).monospaced()
                        Text(verbatim: row.repoName).lineLimit(1).frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
                    Text(verbatim: row.title).sessionFont(weight: .semibold).foregroundStyle(SessionListStyle.bright)
                        .lineLimit(typeSize.isAccessibilitySize ? nil : expanded ? 3 : 1)
                }
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(expanded ? row.collapseLabel : row.expandLabel): \(row.title)")
            if let serverName { IOSServerHint(name: serverName) }
            Text(verbatim: (row.succeeded ? "✓ " : "– ") + row.chip)
                .sessionFont(label: true, weight: row.succeeded ? .semibold : .regular)
                .foregroundStyle(SessionListStyle.ink).padding(.horizontal, 8).padding(.vertical, 4)
                .background(row.succeeded ? SessionListStyle.slate.opacity(0.24) : .clear)
                .overlay {
                    RoundedRectangle(cornerRadius: 6).stroke(
                        row.succeeded ? SessionListStyle.slate : SessionListStyle.brightLine,
                        style: StrokeStyle(lineWidth: 1, dash: row.succeeded ? [] : [4, 3]))
                }
            if row.succeeded {
                Text(verbatim: row.stamp).monospaced().foregroundStyle(SessionListStyle.ink)
                if let ago = row.ago { Text(verbatim: ago).foregroundStyle(SessionListStyle.muted) }
            }
            if history {
                if row.succeeded { Text(verbatim: row.subtasksDone).foregroundStyle(SessionListStyle.muted) }
                ForEach(row.facts) { fact in
                    VStack(alignment: .leading, spacing: 3) {
                        Text(verbatim: fact.label).foregroundStyle(SessionListStyle.muted)
                        Text(verbatim: fact.value).monospaced().foregroundStyle(SessionListStyle.ink)
                    }
                }
            }
            if !expanded || !row.succeeded {
                Text(verbatim: row.summary).foregroundStyle(SessionListStyle.muted)
            }
            if expanded { details }
            if Self.canConfirm(row, canAct: canAct) {
                if let warning = row.migrationWarning {
                    Text(verbatim: warning).foregroundStyle(SessionListStyle.warn)
                }
                Button(action: confirm) {
                    Label(busy ? row.busyLabel : row.ackLabel, systemImage: "checkmark")
                        .sessionFont(label: true, weight: .semibold)
                        .foregroundStyle(SessionListStyle.bright)
                        .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                        .overlay { Rectangle().stroke(SessionListStyle.slate, lineWidth: 1) }
                }
                .buttonStyle(.plain).disabled(busy)
                .accessibilityIdentifier("epic-confirm-\(row.id)")
                Text(verbatim: row.ackHint).foregroundStyle(SessionListStyle.muted)
                if failed { Text(verbatim: row.ackFailure).foregroundStyle(SessionListStyle.warn).accessibilityAddTraits(.updatesFrequently) }
            }
        }
        .sessionFont(label: true)
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(SessionListStyle.panel)
        .overlay { Rectangle().stroke(row.succeeded ? SessionListStyle.slate : SessionListStyle.line, lineWidth: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("epic-outcome-\(row.id)")
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !row.steps.isEmpty {
                Text(verbatim: L.t("integrated_epics_path_heading")).foregroundStyle(SessionListStyle.muted)
                ForEach(row.steps) { step in
                    VStack(alignment: .leading, spacing: 4) {
                        Label(step.label, systemImage: "checkmark.circle").foregroundStyle(SessionListStyle.ink)
                        Text(verbatim: step.value).foregroundStyle(SessionListStyle.muted)
                        if let detail = step.detail { Text(verbatim: detail).monospaced().foregroundStyle(SessionListStyle.muted) }
                    }
                }
            }
            if let url = row.issueURL { link(L.t("integrated_epics_open_issue"), url) }
            if let url = row.landingURL { link(L.t("integrated_epics_open_pr"), url) }
            if !row.children.isEmpty {
                Button { childrenExpanded.toggle() } label: {
                    Label(row.childrenHeading, systemImage: childrenExpanded ? "chevron.down" : "chevron.right")
                        .foregroundStyle(SessionListStyle.ink).frame(minHeight: 44)
                        .contentShape(Rectangle())
                }.buttonStyle(.plain)
                if childrenExpanded {
                    ForEach(row.children) { child in
                        VStack(alignment: .leading, spacing: 4) {
                            Label(child.identity, systemImage: child.integrated ? "checkmark" : "minus")
                            if let title = child.title { Text(verbatim: title).foregroundStyle(SessionListStyle.ink) }
                            if let url = child.issueURL { link(L.t("integrated_epics_open_issue"), url) }
                            if let label = child.prLabel {
                                if let url = child.prURL { link(label, url) } else { Text(verbatim: label).monospaced() }
                            }
                            if let note = child.note { Text(verbatim: note).foregroundStyle(SessionListStyle.warn) }
                        }
                    }
                }
            }
        }
    }

    private func link(_ label: String, _ url: URL) -> some View {
        Link(destination: url) {
            Text(verbatim: label).foregroundStyle(SessionListStyle.ink)
                .padding(.horizontal, 10).frame(minHeight: 44)
                .overlay { Rectangle().stroke(SessionListStyle.brightLine, lineWidth: 1) }
        }.buttonStyle(.plain)
    }
}
