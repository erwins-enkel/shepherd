import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// The web dialog's pure presentation and default-selected arrivals rule.
enum IOSReviewFeedback {
    struct Where: Equatable { let text: String; let mono: Bool }
    struct Selection {
        private var unticked: Set<String> = []
        func contains(_ id: String) -> Bool { !unticked.contains(id) }
        func ids(in items: [ReviewFeedbackItem]) -> [String] { items.filter { contains($0.id) }.map(\.id) }
        mutating func set(_ id: String, selected: Bool) {
            if selected { unticked.remove(id) } else { unticked.insert(id) }
        }
    }

    static func matchesOwner(_ session: Session, current: Session?) -> Bool {
        guard let current, current.id == session.id,
              current.host?.instanceId == session.host?.instanceId else { return false }
        return !RemoteSessionCopy.isDisconnected(current.connection)
    }

    static func countLabel(_ count: Int) -> String {
        count == 1 ? L.t("reviewfeedback_badge_one") : L.t("reviewfeedback_badge_other", String(count))
    }

    static func whereLabel(_ item: ReviewFeedbackItem) -> Where {
        if item.kind.rawValue == "rc" {
            guard let path = item.path, !path.isEmpty else { return .init(text: L.t("reviewfeedback_kind_inline"), mono: false) }
            return .init(text: item.line.map { "\(path):\($0)" } ?? path, mono: true)
        }
        if item.kind.rawValue == "ic" { return .init(text: L.t("reviewfeedback_kind_comment"), mono: false) }
        let key: StaticString
        switch item.reviewState?.rawValue {
        case "approved": key = "reviewfeedback_state_approved"
        case "changes_requested": key = "reviewfeedback_state_changes_requested"
        case "commented": key = "reviewfeedback_state_commented"
        default: key = "reviewfeedback_kind_review"
        }
        return .init(text: L.t(key), mono: false)
    }

    static func refusalCopy(_ reason: ReviewFeedbackSendRefusal) -> String {
        let key: StaticString
        switch reason.rawValue {
        case "not_running": key = "reviewfeedback_not_running"
        case "no_pr": key = "reviewfeedback_refused_no_pr"
        case "pr_closed": key = "reviewfeedback_refused_pr_closed"
        case "nothing_pending": key = "reviewfeedback_refused_nothing_pending"
        case "busy": key = "reviewfeedback_refused_busy"
        default: key = "reviewfeedback_failed"
        }
        return L.t(key)
    }

    /// Text renders inline Markdown only; it has no image fetcher. Strip unsafe link schemes
    /// before SwiftUI can open them. Plain-text fallback never interprets HTML.
    static func body(_ markdown: String) -> AttributedString {
        var text = (try? AttributedString(markdown: markdown,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(markdown)
        for run in text.runs {
            if let link = run.link, IOSPulseActions.safeRunURL(link.absoluteString) == nil { text[run.range].link = nil }
        }
        return text
    }
}

@MainActor @Observable
final class IOSReviewFeedbackCommand {
    private(set) var busy = false
    private(set) var error: String?

    func run(ids: [String], canWrite: Bool,
             action: ([String]) async throws -> ReviewFeedbackSendRefusal?) async {
        guard canWrite, !busy, !ids.isEmpty else { return }
        busy = true; error = nil
        defer { busy = false }
        do { if let refusal = try await action(ids) { error = IOSReviewFeedback.refusalCopy(refusal) } }
        catch { self.error = L.t("reviewfeedback_failed") }
        // Removal belongs exclusively to ReviewFeedbackModel's event/snapshot, including 200.
    }
}
