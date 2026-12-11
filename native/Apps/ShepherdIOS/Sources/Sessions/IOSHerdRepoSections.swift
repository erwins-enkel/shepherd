import SwiftUI
import ShepherdAppCore

/// Regroups lifecycle rows only. Epic members keep their existing cards above this list.
struct IOSHerdRepoSections<Card: View, MirroredCard: View>: View {
    let sections: [IOSMergedSessionPresentation.RepoSection]
    let collapsed: Set<String>
    let status: IOSHerdStatus?
    let toggle: (String) -> Void
    let pickStatus: (IOSHerdStatus) -> Void
    @ViewBuilder let card: (IOSMergedSessionPresentation.Row) -> Card
    @ViewBuilder let mirroredCard: (IOSMergedSessionPresentation.Row) -> MirroredCard

    var body: some View {
        ForEach(sections) { section in
            heading(section)
            if !collapsed.contains(section.key) {
                ForEach(section.rows) { row in
                    if row.mirrored { mirroredCard(row) } else { card(row) }
                }
            }
        }
    }

    private func heading(_ section: IOSMergedSessionPresentation.RepoSection) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 4) { identity(section); counts(section) }
            VStack(alignment: .leading, spacing: 0) { identity(section); counts(section) }
        }
        .sessionFont(label: true, weight: .medium)
        .padding(.top, 6)
        .overlay(alignment: .top) { Rectangle().fill(SessionListStyle.line).frame(height: 1) }
        .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 6))
        .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
    }

    private func identity(_ section: IOSMergedSessionPresentation.RepoSection) -> some View {
        Button { toggle(section.key) } label: {
            HStack(alignment: .top, spacing: 6) {
                if !section.rows.isEmpty {
                    Image(systemName: collapsed.contains(section.key) ? "chevron.right" : "chevron.down")
                        .accessibilityHidden(true)
                }
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: section.name).foregroundStyle(SessionListStyle.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if section.above > 0 {
                        Text(verbatim: L.t("herd_repo_in_groups_above", String(section.above)))
                            .foregroundStyle(SessionListStyle.muted).fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(minWidth: 44, minHeight: 44, alignment: .leading).contentShape(Rectangle())
        }
        .buttonStyle(.plain).disabled(section.rows.isEmpty)
        .accessibilityAddTraits(.isHeader)
        .accessibilityValue(section.rows.isEmpty ? "" : L.t(collapsed.contains(section.key)
            ? "native_ios_group_collapsed" : "native_ios_group_expanded"))
        .accessibilityIdentifier("herd-repo-\(section.name)")
    }

    private func counts(_ section: IOSMergedSessionPresentation.RepoSection) -> some View {
        // Counts never truncate. At accessibility sizes they can occupy two rows.
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 0) { ForEach(IOSHerdStatus.allCases, id: \.self) { count($0, section) } }
                .fixedSize(horizontal: true, vertical: false)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 0) { count(.running, section); count(.idle, section) }
                HStack(spacing: 0) { count(.blocked, section); count(.merge, section) }
            }
            .fixedSize(horizontal: true, vertical: false)
        }
    }

    private func count(_ status: IOSHerdStatus, _ section: IOSMergedSessionPresentation.RepoSection) -> some View {
        IOSHerdStatusCount(status: status, count: section.counts[status, default: 0],
            selected: self.status == status, repo: section.name) { pickStatus(status) }
    }
}
