import SwiftUI
import ShepherdAppCore

/// The session-list lenses share one persisted grouping and one global status filter.
struct IOSHerdGroupBar: View {
    @Binding var layout: IOSHerdLayout
    let status: IOSHerdStatus?
    let showSwitch: Bool
    let clear: () -> Void

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { chip; if showSwitch { grouping } }
            VStack(alignment: .leading, spacing: 0) { chip; if showSwitch { grouping } }
        }
        .sessionFont(label: true)
        .padding(.horizontal, 12)
        .background(SessionListStyle.background)
        .overlay(alignment: .bottom) { Rectangle().fill(SessionListStyle.line).frame(height: 1) }
    }

    @ViewBuilder private var chip: some View {
        if let status {
            Button(action: clear) {
                HStack(spacing: 6) {
                    Text(verbatim: status.label)
                    Image(systemName: "xmark").accessibilityHidden(true)
                }
                .foregroundStyle(status.tint).padding(.horizontal, 8)
                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: L.t("herd_status_chip_aria", status.label)))
            .accessibilityIdentifier("herd-status-clear")
        }
    }

    private var grouping: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) { groupLabel; segments }
            VStack(alignment: .leading, spacing: 0) { groupLabel; segments }
        }
    }

    private var groupLabel: some View {
        Text(verbatim: L.t("herd_group_label")).foregroundStyle(SessionListStyle.muted).fixedSize()
    }

    private var segments: some View {
        HStack(spacing: 0) {
            segment(.stage, key: "herd_group_stage")
            segment(.repo, key: "herd_group_repo")
        }
        .background(SessionListStyle.panel)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L.t("herd_group_aria"))
        .accessibilityIdentifier("herd-group-layout")
    }

    private func segment(_ value: IOSHerdLayout, key: StaticString) -> some View {
        Button { layout = value } label: {
            Text(verbatim: L.t(key)).fixedSize().padding(.horizontal, 10)
                .frame(minWidth: 44, minHeight: 44)
                .foregroundStyle(layout == value ? SessionListStyle.amber : SessionListStyle.muted)
                .background(layout == value ? SessionListStyle.selected : .clear)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(layout == value ? SessionListStyle.amber : .clear).frame(height: 2)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain).accessibilityAddTraits(layout == value ? .isSelected : [])
        .accessibilityIdentifier("herd-group-layout-\(value.rawValue)")
    }
}

/// Shared count button: its label, selected state and global scope also serve VoiceOver.
struct IOSHerdStatusCount: View {
    let status: IOSHerdStatus
    let count: Int
    let selected: Bool
    var repo: String? = nil
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(verbatim: "\(status.glyph)\(count)").monospacedDigit().fixedSize()
                .foregroundStyle(status.tint).opacity(count == 0 ? 0.6 : 1)
                .padding(.horizontal, 4).frame(minWidth: 44, minHeight: 44)
                .background(selected ? SessionListStyle.selected : .clear)
                .overlay(alignment: .bottom) {
                    Rectangle().fill(selected ? status.tint : .clear).frame(height: 2)
                }
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .sessionFont(label: true)
        .accessibilityLabel(Text(verbatim: repo.map {
            L.t("herd_repo_count_aria", status.label, String(count), $0)
        } ?? L.t("topbar_tally_status_aria", status.label, String(count))))
        .accessibilityHint(Text(verbatim: status.hint(selected: selected)))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier(repo.map { "herd-repo-count-\($0)-\(status.rawValue)" } ?? "herd-tally-\(status.rawValue)")
    }
}


struct IOSHerdTallies: View {
    let tallies: IOSMergedSessionPresentation.Tallies
    let status: IOSHerdStatus?
    let pick: (IOSHerdStatus) -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 4) {
            Text(verbatim: String(tallies.total)).monospacedDigit().fixedSize()
                .foregroundStyle(SessionListStyle.ink).frame(minHeight: 44)
                .accessibilityLabel(Text(verbatim: "\(L.t("native_herd_counter_total")): \(tallies.total)"))
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 0) { ForEach(IOSHerdStatus.allCases, id: \.self) { count($0) } }
                    .fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading, spacing: 0) {
                    HStack(spacing: 0) { count(.running); count(.idle) }
                    HStack(spacing: 0) { count(.blocked); count(.merge) }
                }
                .fixedSize(horizontal: true, vertical: false)
            }
        }
        .sessionFont(label: true).accessibilityIdentifier("herd-tallies")
    }

    private func count(_ status: IOSHerdStatus) -> some View {
        IOSHerdStatusCount(status: status, count: tallies[status], selected: self.status == status) { pick(status) }
    }
}
