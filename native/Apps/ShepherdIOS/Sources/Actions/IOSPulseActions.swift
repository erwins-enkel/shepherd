import Foundation
import ShepherdKit

/// Text-free subset of the web pulse: only verdicts with operator actions.
enum IOSPulseKind: Equatable {
    case overdue(Components.Schemas.WorkflowJob)
    case looping(Int)
}

enum IOSPulseActions {
    static func overdueAfterMs(_ typicalMs: Double) -> Double {
        typicalMs + max(typicalMs * 0.5, 180_000)
    }

    static func trailingCiFixes(_ steers: [Components.Schemas.SteerLogEntry]) -> Int {
        var count = 0
        var head: String?
        for entry in steers.reversed() {
            guard entry.kind == "ci_fix" else { break }
            let sha = entry.headSha.flatMap { $0.isEmpty ? nil : $0 }
            if let sha, let head, sha != head { break }
            if head == nil { head = sha }
            count += 1
        }
        return count
    }

    /// The greatest elapsed/usual ratio wins, matching runningFocus in session-pulse.ts.
    static func runningFocus(_ jobs: [Components.Schemas.WorkflowJob], nowMs: Double) -> Components.Schemas.WorkflowJob? {
        jobs.filter { job in
            guard job.state.known == .pending, let start = job.startedAt,
                  let typical = job.typicalMs, typical > 0 else { return false }
            return nowMs - Double(start) > overdueAfterMs(Double(typical))
        }.reduce(nil) { best, job in
            guard let best else { return job }
            let ratio = (nowMs - Double(job.startedAt!)) / Double(job.typicalMs!)
            let previous = (nowMs - Double(best.startedAt!)) / Double(best.typicalMs!)
            return ratio > previous ? job : best
        }
    }

    static func verdict(session: Session, git: GitState?, steers: [Components.Schemas.SteerLogEntry], nowMs: Double) -> IOSPulseKind? {
        guard session.status.known != .blocked, session.status.known != .archived,
              let git, git.state.known == .open else { return nil }
        let count = trailingCiFixes(steers)
        if git.checks.known != .success, count >= 3 { return .looping(count) }
        guard git.checks.known == .pending, let job = runningFocus(git.jobs ?? [], nowMs: nowMs) else { return nil }
        return .overdue(job)
    }

    static func shortName(_ name: String) -> String { name.components(separatedBy: " / ").last ?? name }
    static func safeRunURL(_ raw: String?) -> URL? {
        guard let raw, let url = URL(string: raw),
              ["http", "https"].contains(url.scheme?.lowercased() ?? ""),
              let host = url.host, !host.isEmpty else { return nil }
        return url
    }
    static func typicalMinutes(_ ms: Int) -> String {
        ms < 60_000 ? "<1" : "~\(Int((Double(ms) / 60_000).rounded()))"
    }
    static func tokens(_ n: Int) -> String {
        if n < 1_000 { return String(n) }
        let scale = n < 1_000_000 ? 1_000.0 : 1_000_000.0
        let digits = Double(n) / scale < 10 ? 1 : 0
        return String(format: "%.*f", locale: Locale(identifier: "en_US_POSIX"), digits, Double(n) / scale)
            + (n < 1_000_000 ? "k" : "M")
    }
}
