import Foundation
import Observation
import ShepherdAppCore

/// Device-local pins; the injected launch defaults also isolate previews and tests.
@Observable
@MainActor
final class IOSCommandBarPins {
    enum Result { case pinned, unpinned, full }
    static let storageKey = "shepherd.commandbar.pins"
    static let maxPins = 9
    private(set) var keys: [String]
    @ObservationIgnored private let defaults: UserDefaults

    init(defaults: UserDefaults) {
        self.defaults = defaults
        let raw = defaults.object(forKey: Self.storageKey)
        let values: [Any]
        if let array = raw as? [Any] { values = array }
        else if let string = raw as? String, let data = string.data(using: .utf8),
                let array = (try? JSONSerialization.jsonObject(with: data)) as? [Any] { values = array }
        else { values = [] }
        var seen: Set<String> = []
        keys = Array(values.compactMap { $0 as? String }
            .filter { !$0.isEmpty && seen.insert($0).inserted }.prefix(Self.maxPins))
    }

    func toggle(_ key: String) -> Result {
        if keys.contains(key) {
            write(keys.filter { $0 != key }); return .unpinned
        }
        guard keys.count < Self.maxPins else { return .full }
        write(keys + [key]); return .pinned
    }

    func prune(keep: (String) -> Bool) {
        let next = keys.filter(keep)
        if next.count != keys.count { write(next) }
    }

    private func write(_ next: [String]) {
        keys = next
        defaults.set(next, forKey: Self.storageKey)
    }
}

/// Missing profile entry = nil/not trusted: unknown, disconnected, failed or not loaded in
/// this activation. A loaded empty set is authoritative. Includes both local and remote IDs.
struct IOSCommandBarPinSources: Equatable {
    var sessionIDs: [UUID: Set<String>] = [:]

    func keeps(_ key: String) -> Bool {
        let id = String(key.dropFirst(2))
        switch key.prefix(2) {
        case "s:":
            let parts = id.split(separator: "/", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, let profile = UUID(uuidString: String(parts[0])) else { return false }
            return sessionIDs[profile]?.contains(String(parts[1])) ?? true
        // Repo chips derive from current sessions, not a trusted complete repo index.
        case "r:": return true
        case "l:": return HerdLens.allCases.contains { $0.rawValue == id }
        case "c:": return ["newTask", "nextNeedsYou", "servers"].contains(id)
        default: return false
        }
    }
}
