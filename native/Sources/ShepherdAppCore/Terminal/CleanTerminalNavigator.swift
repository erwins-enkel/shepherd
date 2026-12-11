import Foundation
import ShepherdKit

public struct TerminalPoint: Codable, Equatable, Sendable {
    public var row: Int
    public var col: Int
    public init(row: Int, col: Int) { self.row = row; self.col = col }
}

public enum CleanTerminalError: String, Codable, Sendable {
    case unsupported, unavailable, stale
}

/// Agentless history lives in herdr, not in the renderer's local scrollback.
/// Ports `ui/src/lib/clean-terminal-navigation.ts`; one request in flight at a time.
@MainActor
public final class CleanTerminalNavigator {
    public typealias Ticker = (@escaping @MainActor () -> Void) -> (@MainActor () -> Void)
    private struct Scroll: Decodable {
        let offset_from_bottom: Int
        let max_offset_from_bottom: Int
        let viewport_rows: Int
        var top: Int { max_offset_from_bottom - offset_from_bottom }
    }
    private struct Request: Encodable {
        var id = 0
        let op: String
        var offset: Int?
        var revision: Int?
        var anchor: TerminalPoint?
        var cursor: TerminalPoint?
    }
    private struct Reply: Decodable {
        let id: Int
        let scroll: Scroll?
        let revision: Int?
        let text: String?
        let error: CleanTerminalError?
    }
    private struct Flight {
        let request: Request
        let generation: Int
    }
    private struct Drag {
        let start: TerminalPoint
        var pointer: TerminalPoint
        var anchor: TerminalPoint?
        var cursor: TerminalPoint?
        var revision: Int?
        var moved = false
        var released = false
        var edge = 0
    }

    public private(set) var isEnabled = false
    /// Scroll gestures may queue during negotiation or retry a transient init failure.
    /// A permanently unsupported endpoint falls back to local scrolling.
    public var acceptsScroll: Bool { isEnabled || retryInit || inFlight?.request.op == "init" }
    private var started = false
    private var retryInit = false
    private var dirty = true
    private var state: Scroll?
    private var nextID = 0
    private var generation = 0
    private var inFlight: Flight?
    private var delta: Double = 0
    private var jump: Bool? // true = top, false = bottom
    private var drag: Drag?
    private var resync = false
    private var stopTicker: (@MainActor () -> Void)?
    private let sendFrame: (String) -> Void
    private let paintText: (String) -> Void
    /// Absolute, inclusive selection endpoints plus the absolute top row. The UI clips
    /// to its visible grid and converts to local buffer rows before highlighting.
    public var highlight: (TerminalPoint?, TerminalPoint?, Int) -> Void
    private let onScroll: (Bool) -> Void
    private let onError: (CleanTerminalError) -> Void
    private let copy: (String) -> Void
    private let ticker: Ticker

    public init(send: @escaping (String) -> Void, paint: @escaping (String) -> Void,
                highlight: @escaping (TerminalPoint?, TerminalPoint?, Int) -> Void = { _, _, _ in },
                onScroll: @escaping (Bool) -> Void, onError: @escaping (CleanTerminalError) -> Void,
                copy: @escaping (String) -> Void, ticker: Ticker? = nil) {
        sendFrame = send; paintText = paint; self.highlight = highlight
        self.onScroll = onScroll; self.onError = onError; self.copy = copy
        self.ticker = ticker ?? { tick in
            let task = Task { @MainActor in
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(60))
                    guard !Task.isCancelled else { return }
                    tick()
                }
            }
            return { task.cancel() }
        }
    }

    public static func cleanTerminalControlSupported(serverVersion: String?) -> Bool {
        guard let serverVersion, let version = SemanticVersion.parse(serverVersion),
              let minimum = SemanticVersion.parse("2.8.0") else { return false }
        return version >= minimum
    }

    /// True means suppress this live chunk while dragging over a stable snapshot.
    @discardableResult
    public func outputArrived() -> Bool {
        dirty = true
        if !started { started = true; send(Request(op: "init")) }
        return drag?.moved == true
    }

    public func handleControl(_ frame: String) {
        guard frame.hasPrefix(PTYConnection.cleanTerminalPrefix),
              let reply = try? JSONDecoder().decode(Reply.self,
                from: Data(frame.dropFirst(PTYConnection.cleanTerminalPrefix.count).utf8)),
              let waiting = inFlight, reply.id == waiting.request.id else { return }
        inFlight = nil
        if waiting.generation != generation && waiting.request.op != "init" { pump(); return }
        if let error = reply.error { failure(error, command: waiting.request); return }
        if let scroll = reply.scroll {
            state = scroll; dirty = false
            onScroll(scroll.offset_from_bottom > 0)
        }
        switch waiting.request.op {
        case "init": isEnabled = true
        case "selection":
            let text = (reply.text ?? "").replacingOccurrences(of: "[ \\t]+(\\r?\\n|$)",
                with: "$1", options: .regularExpression)
            if !text.isEmpty { copy(text) }
            stopEdge(); drag = nil; resync = true
        default:
            if let revision = drag?.revision, revision != reply.revision {
                cancel(); onError(.stale)
            } else if drag?.moved == true, drag?.anchor == nil, let state {
                let anchor = absolute(drag!.start, state)
                drag?.anchor = anchor
                drag?.revision = reply.revision
            }
            if let text = reply.text { paint(text) }
            updateCursor()
        }
        pump()
    }

    public func scroll(lines: Double) {
        guard lines.isFinite else { return }
        if !isEnabled && inFlight?.request.op != "init" {
            guard retryInit else { return }
            retryInit = false; send(Request(op: "init"))
        }
        delta += lines
        pump()
    }

    public func top() { jump(toTop: true) }
    public func bottom() { jump(toTop: false) }
    private func jump(toTop: Bool) {
        guard isEnabled else { return }
        cancel(); resync = false; jump = toTop; pump()
    }

    public func cancel() {
        generation += 1
        stopEdge()
        resync = resync || drag?.moved == true || inFlight?.request.op == "snapshot"
        drag = nil; delta = 0; jump = nil
        highlight(nil, nil, state?.top ?? 0)
        // Match the web's microtask: reset/jump gets to finish before recovery starts.
        Task { @MainActor [weak self] in self?.pump() }
    }

    public func reset() {
        cancel()
        started = false; isEnabled = false; retryInit = false
        inFlight = nil; state = nil; dirty = true; resync = false
        onScroll(false)
    }

    public func beginSelection(at point: TerminalPoint) {
        cancel()
        guard isEnabled else { return }
        resync = false
        drag = Drag(start: point, pointer: point)
    }

    public func moveSelection(to point: TerminalPoint, edge: Int) {
        guard drag != nil, drag?.released == false else { return }
        drag?.pointer = point
        if point != drag?.start { drag?.moved = true }
        drag?.edge = min(1, max(-1, edge))
        updateCursor()
        if edge == 0 { stopEdge() }
        else if stopTicker == nil { stopTicker = ticker { [weak self] in self?.edgeTick() } }
        pump()
    }

    public func endSelection() {
        stopEdge()
        guard drag?.moved == true else { drag = nil; return }
        updateCursor(); drag?.released = true; pump()
    }

    private func send(_ command: Request) {
        nextID += 1
        var request = command; request.id = nextID
        guard let data = try? JSONEncoder().encode(request) else { return }
        inFlight = Flight(request: request, generation: generation)
        sendFrame(PTYConnection.cleanTerminalPrefix + String(decoding: data, as: UTF8.self))
    }

    private func pump() {
        guard inFlight == nil, isEnabled, let state else { return }
        if (dirty && (abs(delta) >= 1 || jump != nil)) ||
            (drag?.moved == true && drag?.anchor == nil) || resync {
            resync = false; send(Request(op: "snapshot")); return
        }
        if abs(delta) >= 1 || jump != nil {
            let wanted: Int
            if let jump { wanted = jump ? state.max_offset_from_bottom : 0 }
            else {
                wanted = Int(max(0, min(Double(state.max_offset_from_bottom),
                    Double(state.offset_from_bottom) + delta.rounded(.towardZero))))
            }
            delta -= delta.rounded(.towardZero); jump = nil
            if wanted != state.offset_from_bottom { send(Request(op: "scroll", offset: wanted)); return }
        }
        if let drag, drag.released, let anchor = drag.anchor, let cursor = drag.cursor, let revision = drag.revision {
            send(Request(op: "selection", revision: revision, anchor: anchor, cursor: cursor))
        }
    }

    private func failure(_ error: CleanTerminalError, command: Request) {
        let dropped = drag?.moved == true
        cancel(); resync = dropped
        if command.op == "init" {
            isEnabled = false; retryInit = error != .unsupported
            if error == .stale { return }
        }
        onError(error); pump()
    }

    private func absolute(_ point: TerminalPoint, _ state: Scroll) -> TerminalPoint {
        TerminalPoint(row: state.top + point.row, col: point.col)
    }

    private func updateCursor() {
        guard let state, drag?.anchor != nil, let pointer = drag?.pointer else { return }
        drag?.cursor = absolute(pointer, state)
        highlight(drag?.anchor, drag?.cursor, state.top)
    }

    private func stopEdge() { stopTicker?(); stopTicker = nil }
    private func edgeTick() {
        guard let drag, drag.moved, !drag.released, let state, drag.edge != 0 else { stopEdge(); return }
        guard inFlight == nil else { return }
        if drag.edge > 0 ? state.offset_from_bottom >= state.max_offset_from_bottom : state.offset_from_bottom == 0 {
            stopEdge(); return
        }
        delta += Double(drag.edge * 3); pump()
    }

    private func paint(_ text: String) {
        let rows = text.replacingOccurrences(of: "(?:\\r?\\n)+$", with: "", options: .regularExpression)
            .replacingOccurrences(of: "\\r?\\n", with: "\r\n", options: .regularExpression)
        paintText("\u{1b}[0m\u{1b}[H\u{1b}[2J" + rows)
    }
}
