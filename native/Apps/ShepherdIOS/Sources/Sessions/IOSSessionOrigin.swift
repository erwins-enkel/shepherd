import ShepherdAppCore
import ShepherdKit

/// Who started a session (#3999, the web's `session-origin.ts`): a repo schedule, the auto-drain
/// queue, or the operator. The herd's origin filter narrows the list by it; groups stay as they are.
enum IOSSessionOrigin: String, CaseIterable, Identifiable {
    case scheduled, drain, manual

    /// A scheduled run counts as scheduled even when it is also an unattended spawn.
    init(_ session: Session) {
        if session.scheduleId?.isEmpty == false { self = .scheduled } else { self = session.auto ? .drain : .manual }
    }

    var id: String { rawValue }
    var labelKey: StaticString {
        switch self {
        case .scheduled: "herd_origin_scheduled"
        case .drain: "herd_origin_drain"
        case .manual: "herd_origin_manual"
        }
    }

    /// Sessions per origin of what the current lens and repo filter list, before the origin filter,
    /// so every chip says what picking it would show.
    struct Counts: Equatable {
        private(set) var scheduled = 0, drain = 0, manual = 0
        var total: Int { scheduled + drain + manual }
        subscript(origin: IOSSessionOrigin) -> Int {
            switch origin {
            case .scheduled: scheduled
            case .drain: drain
            case .manual: manual
            }
        }
        mutating func add(_ session: Session) {
            switch IOSSessionOrigin(session) {
            case .scheduled: scheduled += 1
            case .drain: drain += 1
            case .manual: manual += 1
            }
        }
    }

    /// Whether the filter is worth offering: only on a lens that lists sessions, and only once a
    /// non-manual session is in it (or the filter is on) — a manual-only herd keeps its chrome.
    static func offered(lens: HerdLens, filter: IOSSessionOrigin?, counts: Counts) -> Bool {
        guard lens == .all || lens == .ready || lens == .done else { return false }
        return filter != nil || counts.scheduled + counts.drain > 0
    }

    /// The empty-list line while the filter is on; the "active filters" variant when a repo filter
    /// or the Ready lens narrows the list too.
    static func emptyText(_ origin: IOSSessionOrigin, lens: HerdLens, repos: Set<String>) -> String {
        let label = L.t(origin.labelKey)
        return repos.isEmpty && lens != .ready ? L.t("herd_origin_filter_empty", label) : L.t("herd_origin_filters_empty", label)
    }
}
