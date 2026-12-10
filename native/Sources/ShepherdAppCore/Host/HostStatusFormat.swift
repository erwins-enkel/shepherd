import Foundation
import ShepherdKit

public enum HostStatusFormat {
    public static func bytes(_ value: Int?) -> String {
        guard let value else { return "—" }
        return ByteCountFormatter.string(fromByteCount: Int64(value), countStyle: .binary)
    }

    public static func percent(_ value: Double?) -> String {
        guard let value else { return "—" }
        return value.formatted(.number.precision(.fractionLength(0...2))) + " %"
    }
}

/// What the check slot can do right now and how close the host is to the brake — the iOS/macOS
/// mirror of the web's `heavy-slot.ts` (`slotStatus`, `slotCells`, `ramGauge`, `psiGauge`).
public enum CheckSlotModel {
    public typealias Snapshot = Components.Schemas.HeavySlotSnapshot

    /// A bar cut at the brake line, as fractions of its whole scale that sum to 1: used up to the
    /// line, used past it, still free before it, and the brake zone beyond.
    public struct Zones: Equatable, Sendable {
        public var used: Double
        public var over: Double
        public var free: Double
        public var reserve: Double

        /// The zones of a bar filled to `used` with its brake line at `limit`, both 0...1 of the scale.
        public init(used: Double, limit: Double) {
            let u = min(1, max(0, used))
            let b = min(1, max(0, limit))
            self.used = min(u, b)
            over = max(0, u - b)
            free = max(0, b - u)
            reserve = 1 - max(u, b)
        }
    }

    public struct RamGauge: Equatable, Sendable {
        public var zones: Zones
        public var freeBytes: Int
        public var usedBytes: Int
        public var totalBytes: Int
        /// The brake engages below this much free RAM; nil from an older server (no brake zone).
        public var minBytes: Int?
        /// Free before the brake engages. Nil without `minBytes`.
        public var usableBytes: Int?
        /// Free RAM is below `minBytes`: this is what holds the brake.
        public var short: Bool
    }

    /// RAM as used | free before the brake | brake zone, or nil when the host didn't report it.
    public static func ramGauge(_ s: Snapshot) -> RamGauge? {
        guard let free = s.pressure.ramAvailableBytes, let total = s.pressure.ramTotalBytes, total > 0
        else { return nil }
        let min = s.pressure.ramMinAvailableBytes
        let used = max(0, total - free)
        return RamGauge(
            zones: Zones(used: Double(used) / Double(total), limit: min.map { Double(total - $0) / Double(total) } ?? 1),
            freeBytes: free, usedBytes: used, totalBytes: total, minBytes: min,
            usableBytes: min.map { max(0, free - $0) }, short: min.map { free < $0 } ?? false)
    }

    public struct PsiGauge: Equatable, Sendable {
        public var zones: Zones
        /// Memory PSI `full` avg10, percent.
        public var value: Double
        public var limit: Double
        public var over: Bool
    }

    /// The pressure bar's scale runs half again past the brake limit, so the brake zone stays a third.
    static let psiScale = 1.5

    /// Memory pressure against its brake limit, or nil when either is unknown (macOS has no PSI).
    public static func psiGauge(_ s: Snapshot) -> PsiGauge? {
        guard let v = s.pressure.memFullAvg10, let t = s.pressure.memBrakeThreshold, t > 0 else { return nil }
        return PsiGauge(zones: Zones(used: v / (t * psiScale), limit: 1 / psiScale), value: v, limit: t, over: v > t)
    }

    public enum CellKind: Equatable, Sendable { case held, free, blocked }

    /// Every slot in order: the held ones, then the free ones — blocked while the brake holds.
    public static func cells(_ s: Snapshot) -> [CellKind] {
        let free = max(0, s.capacity - s.holders.count)
        return Array(repeating: .held, count: s.holders.count)
            + Array(repeating: s.brake.active ? .blocked : .free, count: free)
    }

    public enum BrakeCause: Equatable, Sendable { case ram, pressure, hold }

    /// Can a heavy check start here now. A brake `cause` of nil is an older server that doesn't say
    /// why; `leftMs`/`holdMs` are nil unless the server reports the release countdown.
    public enum Status: Equatable, Sendable {
        case free(Int)
        case full(waiting: Int)
        case brake(cause: BrakeCause?, leftMs: Int?, holdMs: Int?)
    }

    public static func status(_ s: Snapshot, nowMs: Int) -> Status {
        let b = s.brake
        if b.active {
            if let releaseAt = b.releaseAt {
                return .brake(cause: .hold, leftMs: max(0, releaseAt - nowMs), holdMs: b.releaseHoldMs)
            }
            let cause: BrakeCause? = switch b.cause {
            case .memoryAvailable: .ram
            case .memoryPressure: .pressure
            case nil: nil
            }
            return .brake(cause: cause, leftMs: nil, holdMs: nil)
        }
        let free = max(0, s.capacity - s.holders.count)
        return free > 0 ? .free(free) : .full(waiting: s.waiters.count)
    }

    /// Whole seconds left on a countdown, never below zero.
    public static func secondsLeft(_ ms: Int) -> Int { max(0, (ms + 999) / 1000) }

    /// How far calm readings are through the brake's hold, in whole seconds; nil without a countdown.
    public static func holdProgress(_ status: Status) -> (done: Int, total: Int)? {
        guard case let .brake(_, leftMs?, holdMs?) = status, holdMs > 0 else { return nil }
        let total = Int((Double(holdMs) / 1000).rounded())
        return (min(total, max(0, total - secondsLeft(leftMs))), total)
    }
}
