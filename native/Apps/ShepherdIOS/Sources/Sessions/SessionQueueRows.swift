import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Up Next: the server's PR block first, then its issue groups. Issues stay metadata; PRs act
/// through the PR sheet (#3022 filter bar on top).
struct IOSUpNextRows: View {
    let model: QueuesModel?
    let repos: Set<String>
    let filter: IOSUpNextFilter
    let select: (String) -> Void
    @Environment(AppModel.self) private var app
    @State private var sort: UpNextSort = .newest
    @State private var expanded: Set<String> = []
    @State private var filterOpen = false
    var body: some View {
        let groups = UpNextPresentation.groups(model?.upNext, sort: sort, repos: repos)
        let prRows = IOSUpNextPrRow.rows([app], named: false)
        let coldNote = UpNextPresentation.coldSkipped([model?.upNext])
        IOSUpNextFilterHeader(filter: filter, repos: repos, sort: $sort, open: $filterOpen)
        if model?.upNext == nil {
            Text(L.t("native_ios_next_waiting")).sessionFont().foregroundStyle(SessionListStyle.muted)
                .listRowBackground(SessionListStyle.background)
        } else {
            IOSUpNextPrSection(rows: prRows, sort: sort, repos: repos, select: { _, id in select(id) })
            switch UpNextPresentation.phase(model?.upNext, failed: model?.upNextLoadFailed ?? false, groups: groups) {
            case .failed: Text(L.t("common_issues_load_failed"))
            case .empty:
                // Skipped cold repos are not "all caught up": the note below says so instead.
                if coldNote != nil, repos.isEmpty { EmptyView() }
                else if case let .filtered(hidden, reasons) = IOSUpNextEmpty.choose(filter, repos: repos) {
                    IOSUpNextFilteredEmpty(hidden: hidden, reasons: reasons) { filterOpen = true }
                } else {
                    Text(repos.isEmpty ? L.t("upnext_empty")
                        : L.t("upnext_repo_filter_empty", repos.sorted().map(DonePresentation.repoBasename).joined(separator: ", ")))
                }
            case .computing: ProgressView(L.t("common_loading"))
            case .ready:
                IOSUpNextSectionLabel(title: L.t("native_ios_upnext_pr_issue_section"),
                                      count: groups.reduce(0) { $0 + $1.totalCount }, identifier: "queues-upnext-issue-section")
            }
            ForEach(groups) { group in
                Text(verbatim: group.title).sessionFont(weight: .semibold)
                    .foregroundStyle(SessionListStyle.bright).listRowBackground(SessionListStyle.background)
                ForEach(group.shown(expanded: expanded.contains(group.id)).map(IOSNextItem.init)) { row in
                    let item = row.item
                    VStack(alignment: .leading, spacing: 6) {
                        Text(verbatim: "#\(item.number) \(item.title)").sessionFont(weight: .semibold)
                        IOSUpNextRepoLine(item: item)
                        if item.priority { Text(L.t("upnext_pill_priority")).sessionFont(label: true).foregroundStyle(SessionListStyle.amber) }
                        IOSUpNextSlotWait(item: item, drain: app.extension(MergeModel.self)?.snapshot.drain ?? [])
                    }
                    .padding(.vertical, 6).listRowBackground(SessionListStyle.panel)
                    .accessibilityIdentifier("queues-upnext-row-\(UpNextPresentation.key(item))")
                }
                if group.items.count > group.cap {
                    Button(expanded.contains(group.id) ? L.t("upnext_show_less") : L.t("upnext_show_all", String(group.totalCount))) {
                        if !expanded.insert(group.id).inserted { expanded.remove(group.id) }
                    }.sessionFont().listRowBackground(SessionListStyle.background)
                }
            }
            if let coldNote { IOSUpNextColdNote(text: coldNote) }
        }
    }
}

/// Cold repos the server left out of Up Next (#2837): named, not shown as an error or an empty
/// queue. Pull to refresh reads them.
struct IOSUpNextColdNote: View {
    let text: String
    var body: some View {
        Text(verbatim: text).sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            .listRowBackground(SessionListStyle.background)
            .accessibilityIdentifier("queues-upnext-cold-skipped")
    }
}

/// The item's repo, tagged FORK or UPSTREAM in a fork repo, and how old a cold repo's row is.
struct IOSUpNextRepoLine: View {
    let item: UpNextItem
    var body: some View {
        HStack(spacing: 6) {
            Text(verbatim: item.repoLabel)
            if let tag = UpNextFilterPresentation.forkTag(item) {
                Text(verbatim: tag.uppercased()).padding(.horizontal, 4)
                    .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.line, lineWidth: 0.5) }
                    .accessibilityLabel(Text(verbatim: tag))
                    .accessibilityIdentifier("queues-upnext-tag-\(UpNextPresentation.key(item))")
            }
            if let asOf = UpNextPresentation.asOf(item) {
                Text(verbatim: asOf).accessibilityIdentifier("queues-upnext-asof-\(UpNextPresentation.key(item))")
            }
        }
        .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
    }
}

/// #4103: the server queued this standalone labeled issue beside an epic, but every shared slot is taken.
struct IOSUpNextSlotWait: View {
    let item: UpNextItem
    let drain: [DrainStatus]
    var body: some View {
        if DrainSlotWait.waiting(drain, repoPath: item.repoPath, issue: item.number) {
            Text(L.t("issuelist_waiting_slot")).sessionFont(label: true).foregroundStyle(SessionListStyle.amber)
                .accessibilityIdentifier("queues-upnext-waiting-\(UpNextPresentation.key(item))")
        }
    }
}

private struct IOSNextItem: Identifiable {
    let item: UpNextItem
    var id: String { UpNextPresentation.key(item) }
}

struct IOSOwedRows: View {
    var showState = true
    let records: [PostMergeSteps]
    let model: MergeModel?
    let select: (String) -> Void
    @Environment(AppModel.self) private var app
    var body: some View {
        if showState, model?.settled != true { ProgressView(L.t("common_loading")) }
        if showState, let error = model?.error { Text(verbatim: error).foregroundStyle(SessionListStyle.red) }
        if showState, model?.settled == true, model?.error == nil, records.isEmpty {
            Text(L.t("owed_empty")).sessionFont().foregroundStyle(SessionListStyle.muted)
                .listRowBackground(SessionListStyle.background)
        }
        ForEach(records, id: \.sessionId) { record in
            VStack(alignment: .leading, spacing: 8) {
                if app.store?.session(id: record.sessionId) != nil {
                    Button { select(record.sessionId) } label: {
                        IOSOwedNavigationLabel(title: "\(record.desig) · \(record.prTitle)")
                    }.buttonStyle(.plain)
                } else { Text(verbatim: "\(record.desig) · \(record.prTitle)").sessionFont(weight: .semibold) }
                Text(verbatim: DonePresentation.repoBasename(record.repoPath)).sessionFont(label: true)
                    .foregroundStyle(SessionListStyle.muted)
                ForEach(record.steps, id: \.id) { step in
                    Label {
                        VStack(alignment: .leading, spacing: 3) {
                            Text(verbatim: step.text).strikethrough(step.doneAt != nil)
                            if step.postMerge { Text(L.t("owed_post_merge_badge")).foregroundStyle(SessionListStyle.blue) }
                        }
                    } icon: { Image(systemName: step.doneAt == nil ? "square" : "checkmark.square") }
                    .sessionFont()
                }
            }
            .padding(.vertical, 8).listRowBackground(SessionListStyle.panel)
            .accessibilityIdentifier("queues-owed-row-\(record.sessionId)")
        }
    }
}

/// The label owns the touch target, so card padding and List row height cannot shrink it.
struct IOSOwedNavigationLabel: View {
    let title: String
    var body: some View {
        Text(verbatim: title).sessionFont(weight: .semibold)
            .frame(minWidth: 44, maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
    }
}
