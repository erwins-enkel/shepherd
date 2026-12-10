import Foundation
import ShepherdKit

/// Task designations (TASK-31) in chat Markdown that name a known session become links that
/// open it (#4283). Mirrors the web's `desigLinks.ts` + `markdownSessionLinks.ts`: same token
/// boundaries, case-insensitive, never inside code or an existing link.
public enum SessionDesigLinks {
    /// Private scheme for a session link; the chat's `openURL` handler consumes it.
    public static let scheme = "x-shepherd-session"

    // `TASK-` + digits, not inside a longer word, a path ("shepherd/task-31") or a longer
    // number ("TASK-311" never links TASK-31).
    private static let token = try! NSRegularExpression(
        pattern: "(?<![A-Za-z0-9_/-])TASK-\\d+(?![A-Za-z0-9_-])", options: [.caseInsensitive])

    /// Upper-cased desig → id for the sessions a chat may link to: those on the same machine as
    /// the chat's session (`host` nil = this server), so equal local designations from different
    /// machines never cross. Only unambiguous, selectable sessions (`visibleSessions`) take part.
    public static func index(_ visible: [Session], sameHostAs session: Session) -> [String: String] {
        let host = session.host?.instanceId
        var index: [String: String] = [:]
        for candidate in visible where candidate.host?.instanceId == host {
            index[candidate.desig.uppercased()] = candidate.id
        }
        return index
    }

    public static func url(sessionID id: String) -> URL? {
        var parts = URLComponents()
        parts.scheme = scheme
        parts.path = id
        return parts.url
    }

    /// The session id a link built by ``url(sessionID:)`` names, or `nil` for any other URL.
    public static func sessionID(_ url: URL) -> String? {
        guard url.scheme == scheme else { return nil }
        let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.path ?? ""
        return id.isEmpty ? nil : id
    }

    /// `text` with every known designation outside code and existing links turned into a link.
    public static func linkify(_ text: AttributedString, live: [String: String]) -> AttributedString {
        guard !live.isEmpty else { return text }
        var result = text
        for run in text.runs.reversed() {
            if run.link != nil || run.inlinePresentationIntent?.contains(.code) == true
                || run.presentationIntent?.components.contains(where: { isCodeBlock($0.kind) }) == true {
                continue
            }
            let plain = String(text[run.range].characters)
            let ns = plain as NSString
            for match in token.matches(in: plain, range: NSRange(location: 0, length: ns.length)).reversed() {
                let desig = ns.substring(with: match.range)
                guard let id = live[desig.uppercased()], let url = url(sessionID: id),
                      let local = Range(match.range, in: plain) else { continue }
                let lower = text.characters.index(run.range.lowerBound,
                    offsetBy: plain.distance(from: plain.startIndex, to: local.lowerBound))
                let upper = text.characters.index(lower, offsetBy: plain.distance(from: local.lowerBound, to: local.upperBound))
                result[lower..<upper].link = url
            }
        }
        return result
    }

    private static func isCodeBlock(_ kind: PresentationIntent.Kind) -> Bool {
        if case .codeBlock = kind { return true }
        return false
    }
}
