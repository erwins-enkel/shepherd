import Foundation
import Observation
import ShepherdKit
import SwiftUI

public enum UpNextSort: String, CaseIterable {
    case recommended, newest, oldest
    case titleAscending = "title-asc"
    case titleDescending = "title-desc"

    static let storageKey = "run.shepherd.mac.upnext.sort"

    public var label: String {
        switch self {
        case .recommended: L.t("upnext_sort_recommended")
        case .newest: L.t("upnext_sort_newest")
        case .oldest: L.t("upnext_sort_oldest")
        case .titleAscending: L.t("upnext_sort_title_asc")
        case .titleDescending: L.t("upnext_sort_title_desc")
        }
    }
}

public struct UpNextGroup: Identifiable {
    public let id: String
    public let title: String
    public let items: [UpNextItem]
    public let totalCount: Int
    public let cap: Int

    public func shown(expanded: Bool) -> [UpNextItem] {
        expanded ? items : Array(items.prefix(cap))
    }
}

public enum UpNextPresentation {
    public enum Phase { case computing, failed, empty, ready }

    public static func updated(_ milliseconds: Int, now: Date) -> String {
        let formatter = DateComponentsFormatter()
        formatter.unitsStyle = .abbreviated
        formatter.allowedUnits = [.hour, .minute, .second]
        formatter.maximumUnitCount = 1
        let age = max(0, now.timeIntervalSince1970 - Double(milliseconds) / 1_000)
        return L.t("upnext_updated_ago", formatter.string(from: age) ?? "—")
    }

    public static func key(_ item: UpNextItem) -> String { "\(item.repoPath)#\(item.number)" }

    /// "as of 2 hr. ago" for a cold repo's row, read from its cache (#2837); nil for a warm one.
    public static func asOf(_ item: UpNextItem, now: Date = Date()) -> String? {
        guard let asOf = item.asOf else { return nil }
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .abbreviated
        let fetched = Date(timeIntervalSince1970: Double(asOf) / 1_000)
        return L.t("upnext_as_of", formatter.localizedString(for: min(fetched, now), relativeTo: now))
    }

    /// "2 cold repos not loaded — refresh to include them", summed over the snapshots (#2837);
    /// nil when none were skipped or the server predates the field.
    public static func coldSkipped(_ snapshots: [UpNextSnapshot?]) -> String? {
        let count = snapshots.reduce(0) { $0 + ($1?.coldSkippedCount ?? 0) }
        guard count > 0 else { return nil }
        return PlacementCopy.plain(count == 1 ? L.t("upnext_cold_skipped_one")
            : L.t("upnext_cold_skipped", String(count)))
    }

    public static func labels(_ item: UpNextItem) -> [String] {
        item.labels.filter { $0 != "shepherd:priority" && !(item.kind.rawValue == "epic" && $0 == "epic") }
    }

    public static func phase(_ snapshot: UpNextSnapshot?, failed: Bool, groups: [UpNextGroup]) -> Phase {
        if groups.contains(where: { !$0.items.isEmpty }) { return .ready }
        if failed || ((snapshot?.failedRepoCount ?? 0) > 0 && snapshot?.sections.isEmpty == true) {
            return .failed
        }
        return snapshot == nil ? .computing : .empty
    }

    public static func groups(_ snapshot: UpNextSnapshot?, sort: UpNextSort,
                       repos: Set<String> = []) -> [UpNextGroup] {
        let sections = (snapshot?.sections ?? []).compactMap { section -> UpNextSection? in
            guard !repos.isEmpty else { return section }
            if section.kind.rawValue == "repo" {
                return section.repoPath.map(repos.contains) == true ? section : nil
            }
            var filtered = section
            filtered.items = section.items.filter { repos.contains($0.repoPath) }
            filtered.totalCount = filtered.items.count
            return filtered.items.isEmpty ? nil : filtered
        }
        if sort == .recommended {
            return sections.enumerated().map { index, section in
                let priority = section.kind.rawValue == "priority"
                return UpNextGroup(id: "section:\(index):\(section.repoPath ?? "priority")",
                    title: priority ? L.t("upnext_priority_section")
                        : section.repoLabel ?? DonePresentation.repoBasename(section.repoPath ?? ""),
                    items: section.items, totalCount: section.totalCount, cap: priority ? 10 : 5)
            }
        }
        let all = sections.flatMap(\.items)
        return [true, false].compactMap { priority in
            let items = all.filter { $0.priority == priority }.sorted { less($0, $1, sort: sort) }
            guard !items.isEmpty else { return nil }
            return UpNextGroup(id: priority ? "priority" : "normal",
                title: priority ? L.t("upnext_priority_section") : L.t("upnext_normal_section"),
                items: items, totalCount: items.count, cap: priority ? 10 : 5)
        }
    }

    private static func less(_ a: UpNextItem, _ b: UpNextItem, sort: UpNextSort) -> Bool {
        switch sort {
        case .newest where a.createdAt != b.createdAt: return a.createdAt > b.createdAt
        case .oldest where a.createdAt != b.createdAt: return a.createdAt < b.createdAt
        case .titleAscending, .titleDescending:
            let comparison = a.title.localizedCompare(b.title)
            if comparison != .orderedSame {
                return comparison == (sort == .titleAscending ? .orderedAscending : .orderedDescending)
            }
        default: break
        }
        for (left, right) in [(a.repoLabel, b.repoLabel), (a.repoPath, b.repoPath)] {
            let comparison = left.localizedCompare(right)
            if comparison != .orderedSame { return comparison == .orderedAscending }
        }
        return a.number < b.number
    }
}

/// What the server's default issue filter hid from Up Next (`UpNextSnapshot.filter`, #3017),
/// bridged through JSON like `IssueFilterSettings`. The rules run server-side; this only describes
/// the result. Mirrors ui/src/lib/components/up-next-filter.ts.
public struct UpNextFilterSummary: Decodable, Equatable, Sendable {
    public struct HiddenBy: Decodable, Equatable, Sendable {
        public let scope: Int
        public let forks: Int
        public let labels: Int
        public let repo: Int?
    }
    struct OptionCounts: Decodable, Equatable, Sendable {
        let scope: [String: Int]
        let forks: [String: Int]
    }
    public let hiddenCount: Int
    public let hiddenBy: HiddenBy
    let hiddenByRepo: [String: Int]
    let optionCounts: OptionCounts

    /// nil for a server before the filter (or an unreadable payload).
    public init?(_ snapshot: UpNextSnapshot?) {
        guard let stats = snapshot?.filter,
              let data = try? JSONEncoder().encode(stats),
              let value = try? JSONDecoder().decode(Self.self, from: data) else { return nil }
        self = value
    }

    /// The visible count were that option picked, the other settings unchanged.
    public func count(_ scope: IssueFilterSettings.Scope) -> Int? { optionCounts.scope[scope.rawValue] }
    public func count(_ forks: IssueFilterSettings.Forks) -> Int? { optionCounts.forks[forks.rawValue] }

    /// Hidden items in view: summed over the sidebar's repo filter, else the whole queue.
    public func hidden(repos: Set<String>) -> Int {
        repos.isEmpty ? hiddenCount : repos.reduce(0) { $0 + (hiddenByRepo[$1] ?? 0) }
    }

    /// The per-rule breakdown, only when it applies to what is in view (no repo filter).
    public func reasons(repos: Set<String>) -> [String] {
        guard repos.isEmpty else { return [] }
        return [
            hiddenBy.scope > 0 ? L.t("upnext_filter_empty_by_scope", String(hiddenBy.scope)) : nil,
            hiddenBy.forks > 0 ? L.t("upnext_filter_empty_by_forks", String(hiddenBy.forks)) : nil,
            hiddenBy.labels > 0 ? L.t("upnext_filter_empty_by_labels", String(hiddenBy.labels)) : nil,
            (hiddenBy.repo ?? 0) > 0 ? L.t("upnext_filter_empty_by_repo", String(hiddenBy.repo ?? 0)) : nil,
        ].compactMap { $0 }
    }
}

public enum UpNextFilterPresentation {
    /// One token per active rule, in rule order.
    public static func chips(_ f: IssueFilterSettings) -> [String] {
        var chips: [String] = []
        if f.scope == .mine { chips.append(L.t("upnext_filter_chip_scope_mine")) }
        if f.scope == .mineUnassigned { chips.append(L.t("upnext_filter_chip_scope_mine_unassigned")) }
        if f.forks == .own { chips.append(L.t("upnext_filter_chip_forks_own")) }
        if f.forks == .hide { chips.append(L.t("upnext_filter_chip_forks_hide")) }
        chips += f.hiddenLabels.map { L.t("upnext_filter_chip_label", $0) }
        return chips
    }

    /// The one-line summary under the popover title.
    public static func summary(_ f: IssueFilterSettings) -> String {
        let tokens = chips(f)
        return tokens.isEmpty ? L.t("upnext_filter_standard") : tokens.joined(separator: " · ")
    }

    /// The labels on the queue plus any already hidden (their items are gone from it), deduped
    /// case-insensitively and sorted.
    public static func labelOptions(_ snapshot: UpNextSnapshot?, hidden: [String]) -> [String] {
        var byKey: [String: String] = [:]
        for label in hidden { byKey[label.lowercased()] = label }
        for section in snapshot?.sections ?? [] {
            for item in section.items {
                for label in item.labels where label.lowercased() != "shepherd:priority" && byKey[label.lowercased()] == nil {
                    byKey[label.lowercased()] = label
                }
            }
        }
        return byKey.values.sorted { $0.localizedCompare($1) == .orderedAscending }
    }

    /// The fork repos with items in the queue.
    public static func forkRepos(_ snapshot: UpNextSnapshot?) -> [String] {
        let names = (snapshot?.sections ?? []).flatMap(\.items).filter { $0.fromFork == true }.map(\.repoLabel)
        return Set(names).sorted { $0.localizedCompare($1) == .orderedAscending }
    }

    /// "Fork" (the operator's own) or "Upstream" for a fork repo's item; nil elsewhere.
    public static func forkTag(_ item: UpNextItem) -> String? {
        guard item.fromFork == true else { return nil }
        return item.mine == true ? L.t("upnext_filter_tag_fork") : L.t("upnext_filter_tag_upstream")
    }
}

public struct UpNextNotice: Identifiable {
    public enum Kind { case created, held, errors }
    public let kind: Kind
    let count: Int
    public var id: Kind { kind }
    public var message: String {
        switch kind {
        case .created: L.t("upnext_started", String(count))
        case .held: L.t("upnext_held", String(count))
        case .errors: L.t("upnext_start_failed", String(count))
        }
    }
}

@MainActor
public struct UpNextCommands {
    var start: ([UpNextStartItem], UpNextStartChoice?) async throws -> UpNextStartResult

    public static func live(_ client: ShepherdClient) -> Self {
        Self(start: { try await client.startUpNext(items: $0, choice: $1) })
    }
}

/// Selection and presentation only; SessionCommandState owns the shared busy/error gate.
@Observable
@MainActor
public final class UpNextPanelState {
    public private(set) var sort: UpNextSort
    public private(set) var selected: Set<String> = []
    public var expanded: Set<String> = []
    public private(set) var confirmation: [UpNextStartItem]?
    public var notices: [UpNextNotice] = []
    @ObservationIgnored private let defaults: UserDefaults

    public init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        sort = defaults.string(forKey: UpNextSort.storageKey).flatMap(UpNextSort.init(rawValue:)) ?? .newest
    }

    public func setSort(_ mode: UpNextSort) {
        sort = mode
        defaults.set(mode.rawValue, forKey: UpNextSort.storageKey)
        confirmation = nil
    }

    public func toggle(_ item: UpNextItem) {
        let key = UpNextPresentation.key(item)
        if !selected.insert(key).inserted { selected.remove(key) }
        confirmation = nil
    }

    public func selectedItems(in items: [UpNextItem]) -> [UpNextItem] {
        var seen: Set<String> = []
        return items.filter { selected.contains(UpNextPresentation.key($0))
            && seen.insert(UpNextPresentation.key($0)).inserted }
    }

    public func reconcile(_ items: [UpNextItem]) {
        selected.formIntersection(items.map(UpNextPresentation.key))
        confirmation = nil
    }

    public func cancelConfirmation() { confirmation = nil }
    public func clearSelection() { selected.removeAll(); confirmation = nil }

    public func reset() {
        clearSelection()
        expanded.removeAll()
        notices.removeAll()
    }

    @discardableResult
    public func requestStart(_ items: [UpNextItem], choice: UpNextStartChoice? = nil,
                      commands: UpNextCommands, gate: SessionCommandState,
                      isCurrent: () -> Bool) async -> Bool {
        guard !items.isEmpty, !gate.busy, isCurrent(), !Task.isCancelled else { return false }
        let requests = items.map {
            UpNextStartItem(repoPath: $0.repoPath, issueRef: .init(
                number: $0.issueRef.number, url: $0.issueRef.url, title: $0.issueRef.title))
        }
        if items.count > 3, confirmation != requests {
            confirmation = requests
            return false
        }
        confirmation = nil
        notices.removeAll()
        return await gate.run({
            let result = try await commands.start(requests, choice)
            guard isCurrent(), !Task.isCancelled else { return }
            // The HTTP outcome does not select an array. Mixed results matter for every status.
            if !result.created.isEmpty { notices.append(.init(kind: .created, count: result.created.count)) }
            if !result.held.isEmpty { notices.append(.init(kind: .held, count: result.held.count)) }
            if !result.errors.isEmpty { notices.append(.init(kind: .errors, count: result.errors.count)) }
            if notices.isEmpty { notices.append(.init(kind: .errors, count: items.count)) }
            selected.subtract(items.map(UpNextPresentation.key))
        }, failureCopy: { L.t("upnext_start_failed", String(items.count)) + "\n" + $0 },
           isCurrent: { isCurrent() && !Task.isCancelled })
    }
}
