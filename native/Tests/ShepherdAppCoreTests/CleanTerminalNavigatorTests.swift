import Foundation
import Testing
import ShepherdKit
@testable import ShepherdAppCore

@MainActor
@Suite struct CleanTerminalNavigatorTests {
    @MainActor private final class Harness {
        var sent: [String] = []
        var painted: [String] = []
        var copied: [String] = []
        var errors: [CleanTerminalError] = []
        var scrolled = false
        var tick: (@MainActor () -> Void)?
        lazy var nav = CleanTerminalNavigator(send: { [unowned self] in sent.append($0) },
            paint: { [unowned self] in painted.append($0) },
            onScroll: { [unowned self] in scrolled = $0 },
            onError: { [unowned self] in errors.append($0) },
            copy: { [unowned self] in copied.append($0) },
            ticker: { [unowned self] action in tick = action; return { [weak self] in self?.tick = nil } })
        var request: [String: Any] {
            (try? JSONSerialization.jsonObject(with: Data(sent.last!.dropFirst(PTYConnection.cleanTerminalPrefix.count).utf8))) as? [String: Any] ?? [:]
        }
        func reply(offset: Int = 0, max: Int = 100, revision: Int = 7, text: String? = nil, error: String? = nil) {
            var value: [String: Any] = ["id": request["id"]!, "scroll": ["offset_from_bottom": offset,
                "max_offset_from_bottom": max, "viewport_rows": 20], "revision": revision]
            value["text"] = text; value["error"] = error
            nav.handleControl(PTYConnection.cleanTerminalPrefix + String(decoding: try! JSONSerialization.data(withJSONObject: value), as: UTF8.self))
        }
        func enable() { #expect(!nav.outputArrived()); reply() }
    }

    @Test func initWaitsForOutputAndCoalescesScroll() {
        let h = Harness()
        h.nav.scroll(lines: 4); h.nav.top(); h.nav.bottom()
        #expect(h.sent.isEmpty)
        #expect(!h.nav.outputArrived())
        #expect(h.request["op"] as? String == "init")
        #expect(!h.nav.acceptsScroll)
        _ = h.nav.outputArrived()
        h.nav.scroll(lines: 2.4); h.nav.scroll(lines: 3.4)
        #expect(h.sent.count == 1)
        h.reply()
        #expect(h.request["offset"] as? Int == 5)
        h.nav.scroll(lines: 500)
        h.reply(offset: 5, text: "a\nb\r\n\n")
        #expect(h.painted == ["\u{1b}[0m\u{1b}[H\u{1b}[2Ja\r\nb"])
        #expect(h.request["offset"] as? Int == 100)
        h.reply(offset: 100)
        h.nav.bottom()
        #expect(h.request["offset"] as? Int == 0)
        h.reply(); h.nav.top()
        #expect(h.request["offset"] as? Int == 100)
    }

    @Test func dirtyScrollSnapshotsBeforeMoving() {
        let h = Harness(); h.enable()
        _ = h.nav.outputArrived()
        h.nav.scroll(lines: 2)
        #expect(h.request["op"] as? String == "snapshot")
        h.reply(max: 110, text: "live\n")
        #expect(h.request["offset"] as? Int == 2)
        #expect(h.painted.last?.hasSuffix("live") == true)
    }

    @Test func selectionUsesRevisionAbsolutePointsAndTrimmedCopy() {
        let h = Harness(); h.enable()
        h.nav.beginSelection(at: .init(row: 1, col: 2))
        #expect(!h.nav.outputArrived())
        h.nav.moveSelection(to: .init(row: 3, col: 4), edge: 0)
        #expect(h.nav.outputArrived())
        #expect(h.request["op"] as? String == "snapshot")
        h.reply(offset: 10, max: 100, text: "screen")
        h.nav.endSelection()
        #expect(h.request["op"] as? String == "selection")
        #expect(h.request["revision"] as? Int == 7)
        #expect((h.request["anchor"] as? [String: Int]) == ["row": 91, "col": 2])
        #expect((h.request["cursor"] as? [String: Int]) == ["row": 93, "col": 4])
        h.reply(text: "one  \r\ntwo\t \n")
        #expect(h.copied == ["one\r\ntwo\n"])
        #expect(h.request["op"] as? String == "snapshot")
    }

    @Test func staleDragCancelsAndResynchronizesDroppedOutput() {
        let h = Harness(); h.enable()
        h.nav.beginSelection(at: .init(row: 0, col: 0))
        h.nav.moveSelection(to: .init(row: 1, col: 1), edge: 1)
        h.reply(text: "before")
        #expect(h.nav.outputArrived())
        h.tick?()
        #expect(h.request["op"] as? String == "snapshot")
        h.reply(revision: 8, text: "after")
        #expect(h.errors == [.stale])
        #expect(!h.nav.outputArrived())
        #expect(h.copied.isEmpty)
        #expect(h.request["op"] as? String == "snapshot")
        #expect(h.tick == nil)
    }

    @Test func initFailuresAndRetryPolicy() {
        for error in ["unsupported", "unavailable", "stale"] {
            let h = Harness(); _ = h.nav.outputArrived(); h.reply(error: error)
            #expect(!h.nav.isEnabled)
            #expect(h.nav.acceptsScroll == (error != "unsupported"))
            h.nav.top(); h.nav.bottom(); h.nav.beginSelection(at: .init(row: 0, col: 0))
            #expect(h.sent.count == 1)
            h.nav.scroll(lines: 2)
            #expect(h.sent.count == (error == "unsupported" ? 1 : 2))
            #expect(h.errors.count == (error == "stale" ? 0 : 1))
            if error != "unsupported" {
                h.nav.scroll(lines: 3); #expect(h.sent.count == 2)
                h.reply(); #expect(h.request["offset"] as? Int == 5)
            }
        }
    }

    @Test func cancellationDiscardsOldRepliesAndResetNegotiatesAgain() {
        let h = Harness(); h.enable()
        h.nav.scroll(lines: 4)
        h.nav.cancel()
        h.reply(offset: 4, text: "obsolete")
        #expect(h.painted.isEmpty)
        h.nav.reset()
        #expect(!h.nav.isEnabled)
        _ = h.nav.outputArrived()
        #expect(h.request["op"] as? String == "init")
        h.nav.cancel(); h.reply()
        #expect(h.nav.isEnabled, "Initial negotiation survives layout cancellation")
    }

    @Test func edgeTickerScrollsAndStopsOnRelease() {
        let h = Harness(); h.enable()
        h.nav.beginSelection(at: .init(row: 2, col: 0))
        h.nav.moveSelection(to: .init(row: 0, col: 0), edge: 1)
        h.reply(text: "screen")
        h.tick?()
        #expect(h.request["offset"] as? Int == 3)
        h.reply(offset: 3, text: "older")
        h.tick?()
        #expect(h.request["offset"] as? Int == 6)
        h.nav.endSelection()
        #expect(h.tick == nil)
    }

    @Test func versionGate() {
        for value in [nil, "", "bad", "2.7.0", "2.8.0-beta.1"] as [String?] {
            #expect(!CleanTerminalNavigator.cleanTerminalControlSupported(serverVersion: value))
        }
        for value in ["2.8.0", "2.8.0+build", "2.9.0", "3.0.0"] {
            #expect(CleanTerminalNavigator.cleanTerminalControlSupported(serverVersion: value))
        }
    }
}
