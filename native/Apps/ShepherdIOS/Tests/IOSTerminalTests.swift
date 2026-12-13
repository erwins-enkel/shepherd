import XCTest
import SwiftUI
import UIKit
import ShepherdKit
@testable import ShepherdAppCore
@testable import ShepherdIOS

@MainActor
private final class IOSFixturePTY: PTYAttaching {
    let controls: AsyncStream<String>
    private let controlsSink: AsyncStream<String>.Continuation
    private(set) var controlFrames: [String] = []
    func sendControl(_ frame: String) { controlFrames.append(frame) }
    func emitControl(_ frame: String) { controlsSink.yield(frame) }
    let output: AsyncStream<Data>
    let lifecycle: AsyncStream<PTYConnection.LifecycleEvent>
    private let outputSink: AsyncStream<Data>.Continuation
    private let lifecycleSink: AsyncStream<PTYConnection.LifecycleEvent>.Continuation
    private(set) var starts = 0
    private(set) var stops = 0
    private(set) var sizes: [(Int, Int)] = []
    private(set) var sent: [Data] = []
    init() {
        (controls, controlsSink) = AsyncStream.makeStream()
        (output, outputSink) = AsyncStream.makeStream()
        (lifecycle, lifecycleSink) = AsyncStream.makeStream()
    }
    func start() { starts += 1 }
    func stop() { stops += 1 }
    func takeOver() {}
    func send(_ bytes: Data) { sent.append(bytes) }
    func resize(cols: Int, rows: Int) { sizes.append((cols, rows)) }
    func emit(_ event: PTYConnection.LifecycleEvent) { lifecycleSink.yield(event) }
    func emit(_ text: String) { outputSink.yield(Data(text.utf8)) }
}

@MainActor
final class IOSTerminalTests: XCTestCase {
    func testCleanNavigationGateAndControlIsolation() async {
        for (clean, version, allows) in [(true, "2.8.0", true), (false, "2.8.0", true),
                                        (true, "2.7.0", true), (true, "2.8.0", false)] {
            let pty = IOSFixturePTY()
            let session = TerminalSessionModel(sessionID: "fixture", allowsInput: allows,
                reply: { _ in }, makeAttachment: { _, _ in pty })
            let model = IOSTerminalPresentation(session: session, allowsInput: allows,
                cleanTerminal: clean, serverVersion: version, reply: { _ in })
            let expected = clean && version == "2.8.0" && allows
            XCTAssertEqual(model.navigator != nil, expected)
            var rendered: [Data] = []
            model.bindRenderer(output: { rendered.append($0) })
            model.rendererMounted(cols: 80, rows: 24)
            model.visibilityChanged(visible: true, active: true)
            pty.emit("live")
            await settle { !rendered.isEmpty }
            if expected {
                XCTAssertEqual(pty.controlFrames.count, 1)
                pty.emitControl(PTYConnection.cleanTerminalPrefix + "{\"id\":1,\"scroll\":{\"offset_from_bottom\":8,\"max_offset_from_bottom\":100,\"viewport_rows\":24}}")
                await settle { model.navigator?.isEnabled == true }
                model.jumpToTail()
                XCTAssertTrue(pty.controlFrames.last?.contains("\"scroll\"") == true)
                XCTAssertTrue(pty.controlFrames.last?.contains("\"offset\":0") == true)
                XCTAssertEqual(rendered, [Data("live".utf8)])
            } else {
                model.jumpToTail()
                XCTAssertTrue(pty.controlFrames.isEmpty)
            }
            model.rendererUnmounted()
        }
    }

    func testCleanScrollAndSelectionUseServerInsteadOfLocalGestures() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let model = IOSTerminalPresentation(session: session, cleanTerminal: true, serverVersion: "2.8.0", reply: { _ in })
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        let coordinator = IOSTerminalHostView.Coordinator(model: model)
        coordinator.bind(view)
        model.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        pty.emit("live")
        await settle { pty.controlFrames.count == 1 && session.phase == .live }
        pty.emitControl(PTYConnection.cleanTerminalPrefix + "{\"id\":1,\"scroll\":{\"offset_from_bottom\":0,\"max_offset_from_bottom\":100,\"viewport_rows\":24}}")
        await settle { model.navigator?.isEnabled == true }
        XCTAssertTrue(view.cleanOwnsScroll)
        XCTAssertFalse(view.gestureRecognizerShouldBegin(view.panGestureRecognizer))
        XCTAssertTrue(view.accessibilityScroll(.up))
        XCTAssertEqual(pty.controlFrames.count, 2)
        XCTAssertTrue(pty.controlFrames.last?.contains("\"offset\":\(view.getTerminal().rows)") == true)
        view.highlight(anchor: .init(row: 101, col: 2), cursor: .init(row: 103, col: 4), top: 100)
        XCTAssertEqual(view.selection.start.row, view.getTerminal().buffer.yDisp + 1)
        XCTAssertEqual(view.selection.end.row, view.getTerminal().buffer.yDisp + 3)
        XCTAssertEqual(view.selection.start.col, 2)
        XCTAssertEqual(view.selection.end.col, 5)
        view.highlight(anchor: nil, cursor: nil, top: 100)
        XCTAssertFalse(view.selection.active)
        let presses = (view.gestureRecognizers ?? []).compactMap { $0 as? UILongPressGestureRecognizer }
        XCTAssertTrue(presses.contains { $0.minimumPressDuration == 0.35 })
        for press in presses {
            XCTAssertEqual(view.gestureRecognizerShouldBegin(press), press.minimumPressDuration == 0.35)
        }
        let point = view.gridPoint(at: CGPoint(x: -10, y: -10))
        XCTAssertEqual(point.row, 0); XCTAssertEqual(point.col, 0)
        IOSTerminalHostView.dismantleUIView(view, coordinator: coordinator)
    }

    func testFontSettingsRendersFontLabelAndAccessibilityValue() throws {
        for points in [9.0, 12.0, 24.0] {
            let settings = IOSTerminalFontSettings(fontSize: .constant(points))
            let renderer = ImageRenderer(content: settings.frame(width: 300, height: 180))
            XCTAssertNotNil(renderer.uiImage, "Rendering evaluates both the label and slider accessibility value")
            XCTAssertEqual(L.t("native_ios_terminal_font_points", String(Int(points))), "\(Int(points)) pt")
        }
    }

    func testDismantleClosesDisplayLinkDetachesAndReleasesTerminal() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        weak var releasedView: IOSWatchingTerminalView?
        autoreleasepool {
            let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
                font: .monospacedSystemFont(ofSize: 12, weight: .regular))
            releasedView = view
            view.terminalDelegate = coordinator
            coordinator.bind(view)
            presentation.visibilityChanged(visible: true, active: true)
            IOSTerminalHostView.dismantleUIView(view, coordinator: coordinator)
            XCTAssertNil(view.terminalDelegate)
            XCTAssertNil(view.onUserScroll)
            XCTAssertNil(view.onWheel)
            XCTAssertNil(session.onOutput)
            XCTAssertNil(session.onClear)
            XCTAssertNil(presentation.scrollToTail)
            XCTAssertEqual(pty.stops, 1)
        }
        // UIKit can release its transient layout/display references on the next turn.
        await settle { releasedView == nil }
    }

    func testAttachmentRequiresActiveVisibleRendererAndClosesOnEveryExit() {
        var attachments: [IOSFixturePTY] = []
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in
            let pty = IOSFixturePTY(); attachments.append(pty); return pty
        })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        var clears = 0
        session.onClear = { clears += 1 }
        presentation.visibilityChanged(visible: true, active: true)
        XCTAssertTrue(attachments.isEmpty)
        presentation.rendererMounted(cols: 50, rows: 20)
        XCTAssertEqual(attachments.count, 1)
        XCTAssertEqual(attachments[0].starts, 1)
        presentation.visibilityChanged(visible: true, active: true)
        XCTAssertEqual(attachments.count, 1)
        presentation.visibilityChanged(visible: true, active: false)
        XCTAssertEqual(attachments[0].stops, 1)
        presentation.visibilityChanged(visible: true, active: true)
        XCTAssertEqual(attachments.count, 2)
        XCTAssertEqual(clears, 2, "A fresh foreground replay clears the previous frame")
        presentation.visibilityChanged(visible: false, active: true)
        XCTAssertEqual(attachments[1].stops, 1)
        presentation.visibilityChanged(visible: false, active: false)
        XCTAssertEqual(attachments[1].stops, 1)
        presentation.rendererUnmounted()
        XCTAssertNil(session.onOutput)
        XCTAssertNil(session.onClear)
    }

    func testUnmountDetachesEvenBeforeSwiftUIDisappearsAndInactiveMountNeverAttaches() {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: false)
        XCTAssertEqual(pty.starts, 0)
        presentation.visibilityChanged(visible: true, active: true)
        XCTAssertEqual(pty.starts, 1)
        presentation.rendererUnmounted()
        XCTAssertEqual(pty.stops, 1)
        XCTAssertFalse(presentation.isAttached)
        presentation.visibilityChanged(visible: false, active: false)
        XCTAssertEqual(pty.stops, 1)
    }

    func testTailFollowStopsForHistoryResumesAtBottomAndResetsOnReplay() {
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in IOSFixturePTY() })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        XCTAssertTrue(presentation.followsTail)
        presentation.userScrolled(position: 0.4, canScroll: true)
        XCTAssertFalse(presentation.followsTail)
        presentation.userScrolled(position: 1, canScroll: true)
        XCTAssertTrue(presentation.followsTail)
        presentation.userScrolled(position: 0, canScroll: false)
        XCTAssertTrue(presentation.followsTail, "No scrollback is not a history position")
        presentation.userScrolled(position: 0.5, canScroll: true)
        var jumps = 0
        presentation.scrollToTail = { jumps += 1 }
        presentation.jumpToTail()
        XCTAssertEqual(jumps, 1)
        XCTAssertTrue(presentation.followsTail)
        presentation.userScrolled(position: 0.5, canScroll: true)
        presentation.replayWillBegin()
        XCTAssertTrue(presentation.followsTail)
    }

    func testPromptSummonsWritingOnlyAtTheTail() {
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in IOSFixturePTY() })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        XCTAssertTrue(presentation.promptSummonsWriting)
        // Scrolled back, the bottom line is history and Latest output sits there.
        presentation.userScrolled(position: 0.4, canScroll: true)
        XCTAssertFalse(presentation.promptSummonsWriting)
        presentation.jumpToTail()
        XCTAssertTrue(presentation.promptSummonsWriting)
        _ = presentation.agentScrolled(lines: 3)
        XCTAssertFalse(presentation.promptSummonsWriting, "The agent's own scroll counts as history too")
        presentation.resetAgentScroll()
        XCTAssertTrue(presentation.promptSummonsWriting)
        presentation.openWriting(focus: true)
        XCTAssertFalse(presentation.promptSummonsWriting)
        presentation.closeWriting()
        XCTAssertTrue(presentation.promptSummonsWriting)
        presentation.screenChanged(["❯ 1. Yes", "  2. No", "Enter to select · ↑/↓ to navigate · Esc to cancel"])
        XCTAssertFalse(presentation.promptSummonsWriting, "A dialog's last line is its footer")
    }

    func testGridResizesOnlyWhenAttachedAndOnlyWhenChanged() {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { cols, rows in
            XCTAssertEqual(cols, 60); XCTAssertEqual(rows, 22); return pty
        })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.resize(cols: 60, rows: 22)
        XCTAssertTrue(pty.sizes.isEmpty)
        presentation.visibilityChanged(visible: true, active: true)
        presentation.resize(cols: 80, rows: 24)
        presentation.resize(cols: 80, rows: 24)
        presentation.resize(cols: 0, rows: 24)
        XCTAssertEqual(pty.sizes.count, 1)
        XCTAssertEqual(pty.sizes[0].0, 80)
        presentation.rendererUnmounted()
    }

    func testWheelTurnsFingerTravelIntoWholeLinesAndCoastsToAStop() {
        var wheel = IOSTerminalWheel(lineHeight: 10)
        XCTAssertEqual(wheel.drag(by: 6), 0)
        XCTAssertEqual(wheel.drag(by: 6), 1, "The remainder carries into the next move")
        XCTAssertEqual(wheel.drag(by: -25), -2)
        XCTAssertEqual(wheel.drag(by: -7), -1)
        wheel.release(velocity: 20)
        XCTAssertNil(wheel.coast(dt: 0.016), "A slow release does not coast")
        wheel.release(velocity: 1_000_000)
        XCTAssertEqual(wheel.velocity, IOSTerminalWheel.maximumVelocity)
        var coasted = 0
        var frames = 0
        while let lines = wheel.coast(dt: 0.016) {
            coasted += lines
            frames += 1
            XCTAssertLessThan(frames, 1000, "Momentum must decay")
        }
        XCTAssertGreaterThan(coasted, 0)
        XCTAssertEqual(wheel.velocity, 0)
        wheel.release(velocity: -3000)
        XCTAssertLessThan(wheel.coast(dt: 0.1) ?? 0, 0, "Flicking up coasts toward newer output")
    }

    func testAgentScrollDepthDrivesLatestOutputAndJumpsWithCtrlEnd() async {
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { core.phase == .live }
        XCTAssertTrue(presentation.agentScrolled(lines: 3))
        XCTAssertFalse(presentation.followsTail)
        XCTAssertTrue(presentation.agentScrolled(lines: -2), "Still above the tail")
        XCTAssertFalse(presentation.followsTail)
        XCTAssertFalse(presentation.agentScrolled(lines: -5), "Reaching the tail ends a coasting flick")
        XCTAssertTrue(presentation.followsTail)
        var jumps = 0
        presentation.scrollToTail = { jumps += 1 }
        presentation.jumpToTail()
        XCTAssertTrue(pty.sent.isEmpty, "At the tail there is nothing to ask the agent for")
        _ = presentation.agentScrolled(lines: 4)
        presentation.jumpToTail()
        XCTAssertEqual(Array(pty.sent.last ?? Data()), Array("\u{1b}[1;5F".utf8))
        XCTAssertTrue(presentation.followsTail)
        XCTAssertEqual(jumps, 2)
        let count = pty.sent.count
        _ = presentation.agentScrolled(lines: 1)
        presentation.resetAgentScroll()
        XCTAssertTrue(presentation.followsTail)
        presentation.jumpToTail()
        _ = presentation.agentScrolled(lines: 1)
        presentation.replayWillBegin()
        XCTAssertTrue(presentation.followsTail)
        presentation.jumpToTail()
        XCTAssertEqual(pty.sent.count, count, "A reset or replay leaves no agent position to jump from")
        presentation.rendererUnmounted()
    }

    func testRendererFeedsLiveBytesAndPreservesHistory() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        pty.emit((0..<100).map { "fixture line \($0)\r\n" }.joined())
        await settle { view.canScroll && session.phase == .live }
        XCTAssertTrue(view.canScroll)
        view.scroll(toPosition: 0.3)
        presentation.userScrolled(position: view.scrollPosition, canScroll: view.canScroll)
        let oldRow = view.getTerminal().buffer.yDisp
        let feed = session.onOutput
        var received = false
        session.onOutput = { bytes in feed?(bytes); received = true }
        pty.emit("new output\r\n")
        await settle { received }
        XCTAssertFalse(presentation.followsTail)
        XCTAssertEqual(view.getTerminal().buffer.yDisp, oldRow)
        presentation.jumpToTail()
        XCTAssertEqual(view.scrollPosition, 1)
        XCTAssertTrue(view.accessibilityScroll(.up))
        XCTAssertFalse(presentation.followsTail)
        let voiceOverRow = view.getTerminal().buffer.yDisp
        received = false
        pty.emit("output during VoiceOver history reading\r\n")
        await settle { received }
        XCTAssertEqual(view.getTerminal().buffer.yDisp, voiceOverRow)
        presentation.jumpToTail()
        presentation.rendererUnmounted()
    }

    func testRendererClearsForegroundReplayAndOnlySendsEmulatorResponses() async {
        var attachments: [IOSFixturePTY] = []
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in
            let pty = IOSFixturePTY(); attachments.append(pty); return pty
        })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        let replay = (0..<100).map { "line \($0)\r\n" }.joined()
        attachments[0].emit(replay)
        await settle { view.canScroll }
        let originalTail = view.getTerminal().buffer.yDisp
        coordinator.send(source: view, data: [3])
        XCTAssertTrue(attachments[0].sent.isEmpty, "Touch/selection output cannot interrupt the agent")
        presentation.visibilityChanged(visible: true, active: false)
        presentation.visibilityChanged(visible: true, active: true)
        XCTAssertEqual(attachments[0].stops, 1)
        XCTAssertFalse(view.canScroll, "Clear the previous frame before replay")
        attachments[1].emit(replay)
        await settle { view.canScroll }
        XCTAssertEqual(view.getTerminal().buffer.yDisp, originalTail, "Replay must not duplicate scrollback")
        attachments[1].emit("\u{1b}[c")
        await settle { !attachments[1].sent.isEmpty }
        presentation.rendererUnmounted()
    }

    func testSwipesBecomeAgentWheelReportsWhileTheAgentTracksTheMouse() async {
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        let pans = view.gestureRecognizers?.filter { $0 is UIPanGestureRecognizer }.count
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        pty.emit((0..<100).map { "fixture line \($0)\r\n" }.joined())
        await settle { view.canScroll && core.phase == .live }
        XCTAssertFalse(view.forwardsSwipesToAgent, "Plain output keeps SwiftTerm's local scrolling")
        // Claude Code turns on button tracking with SGR encoding.
        pty.emit("\u{1b}[?1002h\u{1b}[?1006h")
        await settle { view.agentOwnsScroll }
        XCTAssertTrue(view.forwardsSwipesToAgent)
        XCTAssertFalse(view.gestureRecognizerShouldBegin(view.panGestureRecognizer), "The agent owns the scroll")
        XCTAssertEqual(view.gestureRecognizers?.filter { $0 is UIPanGestureRecognizer }.count, pans,
            "SwiftTerm's inert mouse pan must not compete with the swipe")
        XCTAssertTrue(pty.sent.isEmpty)
        let terminal = view.getTerminal()
        let centre = "\(terminal.cols / 2 + 1);\(terminal.rows / 2 + 1)M"
        XCTAssertEqual(view.onWheel?(2), true)
        XCTAssertEqual(pty.sent.map { String(decoding: $0, as: UTF8.self) },
            ["\u{1b}[<64;\(centre)", "\u{1b}[<64;\(centre)"])
        XCTAssertFalse(presentation.followsTail)
        XCTAssertEqual(view.onWheel?(-1), true)
        XCTAssertEqual(String(decoding: pty.sent.last ?? Data(), as: UTF8.self), "\u{1b}[<65;\(centre)")
        XCTAssertTrue(view.accessibilityScroll(.up))
        XCTAssertEqual(pty.sent.count, 3 + terminal.rows, "VoiceOver pages the agent's view")
        coordinator.send(source: view, data: [3])
        XCTAssertEqual(pty.sent.count, 3 + terminal.rows, "Touch output outside the wheel path stays local")
        presentation.jumpToTail()
        XCTAssertEqual(String(decoding: pty.sent.last ?? Data(), as: UTF8.self), "\u{1b}[1;5F")
        XCTAssertTrue(presentation.followsTail)
        _ = view.onWheel?(1)
        XCTAssertFalse(presentation.followsTail)
        pty.emit("\u{1b}[?1002l")
        await settle { !view.agentOwnsScroll }
        XCTAssertTrue(presentation.followsTail, "Leaving mouse tracking ends the agent's scroll")
        XCTAssertFalse(view.forwardsSwipesToAgent)
        let sentBeforeExit = pty.sent.count
        XCTAssertEqual(view.onWheel?(1), false, "A drag or coast that outlives mouse tracking stops")
        XCTAssertEqual(pty.sent.count, sentBeforeExit, "No wheel report reaches the program that took over")
        XCTAssertTrue(presentation.followsTail)
        presentation.rendererUnmounted()
    }

    func testReadOnlyTerminalNeverForwardsSwipes() async {
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", allowsInput: false, reply: { _ in },
            makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, allowsInput: false, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        pty.emit("\u{1b}[?1002h\u{1b}[?1006h")
        await settle { view.agentOwnsScroll && core.phase == .live }
        XCTAssertFalse(view.forwardsSwipesToAgent, "Read-only keeps local scrolling")
        XCTAssertEqual(view.onWheel?(1), false)
        XCTAssertTrue(pty.sent.isEmpty)
        XCTAssertTrue(presentation.followsTail)
        presentation.rendererUnmounted()
    }

    func testLinkAtPointFindsHyperlinksAndBareURLsAcrossScrollback() {
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        let filler = (0..<40).map { "fixture line \($0)\r\n" }.joined()
        // Claude Code's status line badge: an OSC 8 hyperlink whose visible text is only "#7".
        let line = "PR \u{1b}]8;;https://github.com/o/r/pull/7\u{1b}\\#7\u{1b}]8;;\u{1b}\\ see https://example.com/x\r\n"
        view.feed(byteArray: ArraySlice(Array((filler + line).utf8)))
        let terminal = view.getTerminal()
        let grid = view.getOptimalFrameSize()
        func cell(_ col: Int, _ row: Int) -> CGPoint {
            CGPoint(x: (CGFloat(col) + 0.5) * grid.width / CGFloat(terminal.cols),
                y: (CGFloat(row) + 0.5) * grid.height / CGFloat(terminal.rows))
        }
        XCTAssertGreaterThan(40, terminal.rows, "The link line sits below the first screen")
        XCTAssertEqual(view.link(at: cell(3, 40)), "https://github.com/o/r/pull/7", "The badge opens its hyperlink")
        XCTAssertNil(view.link(at: cell(0, 40)), "Plain text is not a link")
        XCTAssertEqual(view.link(at: cell(14, 40)), "https://example.com/x", "A bare URL opens too")
        XCTAssertNil(view.link(at: cell(3, 0)), "Rows count from the top of the scrollback")
        XCTAssertNil(view.link(at: CGPoint(x: -1, y: 0)))
    }

    func testSelectTextSnapshotJoinsWrappedRowsAndTrimsPadding() {
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        let cols = view.getTerminal().cols
        let long = String(repeating: "a", count: cols - 1) + " b"
        let history = (0..<60).map { "line \($0)\r\n" }.joined()
        view.feed(text: history + "padded   \t\r\n" + long + "\r\n日本 wide\r\n\u{1b}[1mbold\u{1b}[0m\r\n")
        let text = IOSTerminalTextSelection.text(view.getTerminal())
        let lines = text.components(separatedBy: "\n")
        XCTAssertEqual(lines.first, "line 0", "Scrollback is included")
        XCTAssertTrue(lines.contains("padded"), "TUI padding is trimmed")
        XCTAssertTrue(lines.contains(long), "A soft-wrapped row continues its logical line")
        XCTAssertTrue(lines.contains("日本 wide"), "Wide characters keep no filler cells")
        XCTAssertEqual(lines.last, "bold", "Styling is dropped and blank rows below the output are cut")
    }

    func testSelectTextOpensASnapshotAndClosesWithoutSendingInput() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        pty.emit("secret-token rm -rf /tmp/x\r\n")
        await settle { session.phase == .live && IOSTerminalTextSelection.text(view.getTerminal()).contains("secret") }
        let pasteboard = UIPasteboard.general.changeCount
        XCTAssertEqual(view.accessibilityCustomActions?.map(\.name), [L.t("viewport_select_text")],
            "VoiceOver reaches the sheet without a long press")
        _ = view.accessibilityCustomActions?.first?.actionHandler?(view.accessibilityCustomActions![0])
        XCTAssertEqual(presentation.textSelection?.text, "secret-token rm -rf /tmp/x")
        presentation.textSelection = nil
        presentation.openTextSelection()
        let first = presentation.textSelection
        pty.emit("later output\r\n")
        await settle { IOSTerminalTextSelection.text(view.getTerminal()).contains("later") }
        XCTAssertEqual(presentation.textSelection, first, "The sheet is a snapshot, not live")
        presentation.textSelection = nil
        XCTAssertTrue(pty.sent.isEmpty, "Opening and closing never types into the terminal")
        XCTAssertEqual(UIPasteboard.general.changeCount, pasteboard, "Only an explicit Copy fills the pasteboard")
        XCTAssertEqual(session.phase, .live)
        IOSTerminalHostView.dismantleUIView(view, coordinator: coordinator)
        XCTAssertNil(view.onSelectText)
    }

    func testReplyUsesKitRouteAndFailureKeepsDraft() async {
        let recorder = IOSReplyRecorder()
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { text in
            try await recorder.send(text)
        }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { text in try await recorder.send(text) })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        core.promptText = "   "
        XCTAssertFalse(presentation.canSubmitReply)
        core.promptText = "  Read the failing test\nthen fix it  "
        let connectingResult = await presentation.submitReply()
        XCTAssertFalse(connectingResult)
        XCTAssertTrue(recorder.texts.isEmpty)
        pty.emit(.attached)
        await settle { core.phase == .live }
        let result = await presentation.submitReply()
        XCTAssertTrue(result)
        XCTAssertEqual(recorder.texts, ["Read the failing test\nthen fix it"])
        XCTAssertEqual(core.promptText, "")
        recorder.fail = true
        core.promptText = "Preserve this draft"
        let failed = await presentation.submitReply()
        XCTAssertFalse(failed)
        XCTAssertEqual(core.promptText, "Preserve this draft")
        XCTAssertNotNil(presentation.replyError)
        XCTAssertFalse(presentation.replying)
        presentation.rendererUnmounted()
    }

    func testReplyCompletionCannotDismissSheetAfterBackgroundAndCannotOverlap() async {
        let gate = IOSReplyRecorder()
        gate.hold = true
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { text in
            try await gate.send(text)
        }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { text in try await gate.send(text) })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        session.promptText = "first message"
        let reply = Task { await presentation.submitReply() }
        await settle { gate.pending != nil }
        session.promptText = "next draft"
        XCTAssertFalse(presentation.canSubmitReply)
        presentation.visibilityChanged(visible: true, active: false)
        gate.pending?.resume()
        gate.pending = nil
        let completed = await reply.value
        XCTAssertFalse(completed)
        XCTAssertEqual(session.promptText, "next draft")
        XCTAssertEqual(gate.texts, ["first message"])
        presentation.rendererUnmounted()
    }

    func testFailedReplyRetainsDraftAndErrorAcrossSuspensionAndNavigation() async {
        for (navigatingAway, returnBeforeFailure) in [(false, false), (true, false), (false, true), (true, true)] {
            let gate = IOSReplyRecorder()
            gate.hold = true
            gate.fail = true
            var attachments: [IOSFixturePTY] = []
            let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in
                XCTFail("iOS replies must not use the PTY generation's submitPrompt")
            }, makeAttachment: { _, _ in
                let pty = IOSFixturePTY(); attachments.append(pty); return pty
            })
            let presentation = IOSTerminalPresentation(session: session, reply: { text in try await gate.send(text) })
            presentation.rendererMounted(cols: 50, rows: 20)
            presentation.visibilityChanged(visible: true, active: true)
            attachments[0].emit(.attached)
            await settle { session.phase == .live }
            let draft = "  Keep this paragraph\nand its whitespace  "
            session.promptText = draft
            let reply = Task { await presentation.submitReply() }
            await settle { gate.pending != nil }
            XCTAssertEqual(session.promptText, draft)
            if navigatingAway {
                presentation.rendererUnmounted()
                presentation.visibilityChanged(visible: false, active: false)
            } else {
                presentation.visibilityChanged(visible: true, active: false)
            }
            XCTAssertTrue(presentation.replying)
            if returnBeforeFailure {
                presentation.rendererMounted(cols: 50, rows: 20)
                presentation.visibilityChanged(visible: true, active: true)
                attachments[1].emit(.attached)
                await settle { session.phase == .live }
            }
            XCTAssertFalse(presentation.canSubmitReply)
            gate.pending?.resume()
            gate.pending = nil
            let completed = await reply.value
            XCTAssertFalse(completed)
            XCTAssertEqual(session.promptText, draft)
            let error = presentation.replyError
            XCTAssertNotNil(error)
            XCTAssertFalse(presentation.replying)
            if !returnBeforeFailure {
                presentation.rendererMounted(cols: 50, rows: 20)
                presentation.visibilityChanged(visible: true, active: true)
                attachments[1].emit(.attached)
                await settle { session.phase == .live }
            }
            XCTAssertTrue(presentation.canSubmitReply)
            // A subsequent detach must also leave the recovered outcome intact.
            presentation.rendererUnmounted()
            XCTAssertEqual(presentation.replyError, error)
            XCTAssertEqual(session.promptText, draft)
        }
    }

    func testFailedReplyCannotOverwriteNewerDraft() async {
        let gate = IOSReplyRecorder()
        gate.hold = true
        gate.fail = true
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { text in try await gate.send(text) })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        session.promptText = "draft A"
        let reply = Task { await presentation.submitReply() }
        await settle { gate.pending != nil }
        // Even a programmatic edit while the UI is disabled must survive failure.
        session.promptText = "draft B"
        gate.pending?.resume()
        gate.pending = nil
        let completed = await reply.value
        XCTAssertFalse(completed)
        XCTAssertEqual(session.promptText, "draft B")
        XCTAssertEqual(gate.texts, ["draft A"])
        XCTAssertNotNil(presentation.replyError)
        presentation.rendererUnmounted()
    }

    func testReplyEditorIsDisabledWhileSending() async throws {
        let gate = IOSReplyRecorder()
        gate.hold = true
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { text in try await gate.send(text) })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        session.promptText = "draft A"
        // The resting dock has no editor; exercise the writing-state editor.
        presentation.openWriting(focus: false)
        let reply = Task { await presentation.submitReply() }
        await settle { gate.pending != nil }
        defer { gate.pending?.resume(); gate.pending = nil; presentation.rendererUnmounted() }
        let host = UIHostingController(rootView: IOSTerminalReplyBar(model: presentation))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 760))
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer { window.isHidden = true; window.rootViewController = nil }
        host.view.layoutIfNeeded()
        func textView(in view: UIView) -> UIView? {
            if view is UITextView || view is UITextField { return view }
            return view.subviews.lazy.compactMap { textView(in: $0) }.first
        }
        let editor = try XCTUnwrap(textView(in: host.view))
        var acceptsInteraction = true
        var ancestor: UIView? = editor
        while let view = ancestor {
            acceptsInteraction = acceptsInteraction && view.isUserInteractionEnabled
            ancestor = view.superview
        }
        XCTAssertFalse(((editor as? UITextView)?.isEditable ?? (editor as? UITextField)?.isEnabled ?? false) && acceptsInteraction, "The in-flight draft cannot be edited")
        gate.pending?.resume()
        gate.pending = nil
        _ = await reply.value
    }

    func testControllerRetainsPresentationAcrossNavigationAndPrunesArchivedSessions() async throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        let fixture = PreviewData.session(name: "reply state")
        store.apply(.sessionNew(fixture))
        let controller = IOSTerminalController(store: store, app: app)
        defer { controller.teardown() }
        let first = controller.model(for: fixture.id)
        first.session.promptText = "saved draft"
        first.rendererUnmounted()
        for _ in 0..<20 { await Task.yield() }
        let returned = controller.model(for: fixture.id)
        XCTAssertTrue(first === returned)
        XCTAssertEqual(returned.session.promptText, "saved draft")
        store.apply(.sessionArchived(.init(id: fixture.id)))
        await settle { controller.model(for: fixture.id) !== first }
    }

    func testControllerRetainsSelectedDoneSessionUntilNavigationLeavesIt() async throws {
        let launch = try IOSLaunchEnvironment(configuration: .init(isIsolated: true))
        let app = launch.makeModel()
        let store = try SessionStore(profile: ServerProfile(name: "fixture",
            baseURL: URL(string: "http://127.0.0.1:1")!, mode: .local), credentials: InMemoryCredentialStore())
        let archived = PreviewData.session(id: "archived", name: "Done session")
        app.selectedSessionID = archived.id
        let controller = IOSTerminalController(store: store, app: app)
        defer { controller.teardown() }
        let first = controller.model(for: archived.id)
        first.session.promptText = "archived draft"
        for _ in 0..<20 { await Task.yield() }
        XCTAssertTrue(controller.model(for: archived.id) === first)
        // Unrelated live-list changes must not prune the selected Done detail.
        store.apply(.sessionNew(PreviewData.session(id: "live", name: "live session")))
        for _ in 0..<20 { await Task.yield() }
        XCTAssertTrue(controller.model(for: archived.id) === first)
        XCTAssertEqual(first.session.promptText, "archived draft")
        app.selectedSessionID = nil
        await settle { controller.model(for: archived.id) !== first }
    }

    func testKeyPaletteMatchesWebAndIsGatedByVisibilityAndIsolation() async {
        let expected: [IOSTerminalKey: [UInt8]] = [
            .escape: [27], .left: [27, 91, 68], .right: [27, 91, 67],
            .up: [27, 91, 65], .down: [27, 91, 66], .tab: [9], .space: [32],
            .ctrlA: [1], .ctrlE: [5], .ctrlU: [21], .ctrlC: [3], .ctrlD: [4], .enter: [13]
        ]
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.rendererMounted(cols: 50, rows: 20)
        presentation.visibilityChanged(visible: true, active: true)
        presentation.sendKey(.ctrlC)
        XCTAssertTrue(pty.sent.isEmpty)
        pty.emit(.attached)
        await settle { core.phase == .live }
        for key in IOSTerminalKey.allCases {
            presentation.sendKey(key)
            XCTAssertEqual(Array(pty.sent.last ?? Data()), expected[key])
            XCTAssertFalse(key.accessibilityLabel.hasPrefix("controlkey_"))
        }
        let count = pty.sent.count
        let isolated = IOSTerminalPresentation(session: core, allowsInput: false, reply: { _ in XCTFail("Isolated reply") })
        isolated.rendererMounted(cols: 50, rows: 20)
        isolated.visibilityChanged(visible: true, active: true)
        isolated.sendKey(.ctrlC)
        XCTAssertEqual(pty.sent.count, count)
        presentation.visibilityChanged(visible: false, active: true)
        presentation.sendKey(.enter)
        XCTAssertEqual(pty.sent.count, count)
        isolated.rendererUnmounted()
        presentation.rendererUnmounted()
    }

    func testDialogFooterMarksAnOpenDialogOnlyInTheScreenTail() {
        let question = ["☐ Bild einfügen", "Was soll damit passieren?", "❯ 1. Ganz entfernen (Recommended)",
            "  2. Behalten, aber klarer", "  3. Type something.", "", "  4. Chat about this", "",
            "Enter to select · ↑/↓ to navigate · Esc to cancel"]
        XCTAssertTrue(IOSTerminalDialog.isOpen(question))
        // A permission prompt, and a footer wrapped by a narrow pane.
        XCTAssertTrue(IOSTerminalDialog.isOpen(["Do you want to proceed?", "❯ 1. Yes", "  2. No",
            "Esc to cancel · Tab to amend"]))
        XCTAssertTrue(IOSTerminalDialog.isOpen(["❯ 1. Yes", "Enter to", "select · ↑/↓ to navigate"]))
        // Printed prose and the at-rest prompt carry no footer.
        XCTAssertFalse(IOSTerminalDialog.isOpen(["Plan:", "1. Detect the footer", "2. Swap the bars", "",
            "❯ ", "? for shortcuts"]))
        // A footer above the 15-row window is history, not the live dialog; blank rows do not count.
        let footer = "Enter to select · ↑/↓ to navigate"
        XCTAssertFalse(IOSTerminalDialog.isOpen([footer] + (1...15).map { "output \($0)" }))
        XCTAssertTrue(IOSTerminalDialog.isOpen([footer] + (1...14).map { "output \($0)" } + ["", "   "]))
    }

    func testCodexQuestionFooterOffersTheKeyItNames() {
        let shift = IOSCodexQuestions.shortcut(["Working…", "? 2 questions · 18s\r", " shift+← to answer  "])
        XCTAssertEqual(shift, .init(sequence: "\u{1b}[1;2D", keycap: "Shift + ←"))
        XCTAssertEqual(IOSCodexQuestions.shortcut(["? 1 question", "Alt + ↑ to answer"])?.sequence, "\u{1b}[1;3A")
        // A mention in the conversation, or one footer line alone, never lights the button.
        XCTAssertNil(IOSCodexQuestions.shortcut(["Press shift+← to answer the 2 questions"]))
        XCTAssertNil(IOSCodexQuestions.shortcut(["? 2 questions · 18s", "output"]))
        XCTAssertNil(IOSCodexQuestions.shortcut(["shift+← to answer"]))

        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        presentation.screenChanged(["? 2 questions", "shift+← to answer"])
        XCTAssertEqual(presentation.codexQuestions?.keycap, "Shift + ←")
        XCTAssertFalse(presentation.dialogOpen, "the footer is not a Claude dialog: the reply bar stays")
        presentation.screenChanged(["❯ "])
        XCTAssertNil(presentation.codexQuestions)
        XCTAssertTrue(L.t("native_ios_codex_questions_open", "Shift + ←").hasSuffix(" · Shift + ←"))
    }

    func testSelectedOptionCaretMarksAFooterlessDialog() {
        // AskUserQuestion's review screen ends at its last option: no key-hint footer.
        let review = ["←  ☒ Höhe  ☒ Leiste  ✔ Submit  →", "Review your answers",
            "│ ● Wie hoch darf das Editorfeld werden?", "→ Unbegrenzt mitwachsen (Empfohlen)",
            "● Wann ist die Formatierleiste zu sehen?", "→ Immer, über dem Feld (Empfohlen)", "",
            "Ready to submit your answers?", "", "❯ 1. Submit answers", "  2. Cancel"]
        XCTAssertTrue(IOSTerminalDialog.isOpen(review))
        XCTAssertTrue(IOSTerminalDialog.isOpen(["│ ❯ 1. Yes", "│   2. No"]))
        XCTAssertTrue(IOSTerminalDialog.isOpen(["  1. Yes", "> 2) No"]))
        // The at-rest prompt and a sent message carry a caret but no option number.
        XCTAssertFalse(IOSTerminalDialog.isOpen(["❯ Resume", "● Picking up the plan.", "❯ ", "? for shortcuts"]))
        // A caret above the 15-row window is history, not the live dialog.
        XCTAssertFalse(IOSTerminalDialog.isOpen(["❯ 1. Submit answers"] + (1...15).map { "output \($0)" }))

        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.screenChanged(review)
        XCTAssertTrue(presentation.answersWithKeys)
    }

    func testDialogKeyRowYieldsToTheWritingStateAndReturnsWhenItCloses() {
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        let dialog = ["❯ 1. Yes", "  2. No", "Enter to select · ↑/↓ to navigate · Esc to cancel"]
        presentation.screenChanged(dialog)
        XCTAssertTrue(presentation.answersWithKeys)
        // ⌨ opens writing for a free-text answer; keyboard down or a sent reply closes it again.
        presentation.openWriting(focus: true)
        XCTAssertFalse(presentation.answersWithKeys)
        presentation.closeWriting()
        XCTAssertTrue(presentation.answersWithKeys)
        // A dialog that appears mid-writing keeps the draft until writing closes.
        presentation.screenChanged(["❯ ", "? for shortcuts"])
        presentation.openWriting(focus: true)
        presentation.screenChanged(dialog)
        XCTAssertFalse(presentation.answersWithKeys)
        presentation.closeWriting()
        XCTAssertTrue(presentation.answersWithKeys)
        // A picker takes the draft's focus and closes writing; its bar stays until it returns.
        presentation.openWriting(focus: true)
        presentation.pickingAttachment = true
        presentation.closeWriting()
        XCTAssertFalse(presentation.answersWithKeys)
        presentation.pickingAttachment = false
        XCTAssertTrue(presentation.answersWithKeys)
        presentation.screenChanged(["❯ ", "? for shortcuts"])
        XCTAssertFalse(presentation.answersWithKeys)
    }

    func testScreenChangesToggleTheDialogAndReplayOrUnmountClearIt() {
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        let dialog = ["❯ 1. Yes", "  2. No", "Esc to cancel"]
        presentation.screenChanged(dialog)
        XCTAssertTrue(presentation.dialogOpen)
        presentation.screenChanged(["❯ ", "? for shortcuts"])
        XCTAssertFalse(presentation.dialogOpen)
        presentation.screenChanged(dialog)
        presentation.replayWillBegin()
        XCTAssertFalse(presentation.dialogOpen)
        presentation.screenChanged(dialog)
        presentation.rendererUnmounted()
        XCTAssertFalse(presentation.dialogOpen)
    }

    func testRendererDetectsADialogOnScreenAndItsDisappearance() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        pty.emit(["☐ Bild einfügen", "", "Was soll damit passieren?", "",
            "❯ 1. Ganz entfernen (Recommended)", "  2. Behalten, aber klarer", "  3. Type something.", "",
            "Enter to select · ↑/↓ to navigate · Esc to cancel"].joined(separator: "\r\n"))
        await settle { presentation.dialogOpen }
        // Answered: the agent repaints without the dialog.
        pty.emit("\u{1b}[2J\u{1b}[H⏺ Removing the menu entry…\r\n\r\n❯ ")
        await settle { !presentation.dialogOpen }
        coordinator.cancelScreenScan()
        presentation.rendererUnmounted()
    }

    func testDialogPaintedWhileReadingHistoryIsFoundOnReturnToTheTail() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        pty.emit((0..<100).map { "history line \($0)\r\n" }.joined())
        await settle { view.canScroll }
        view.scroll(toPosition: 0.3)
        presentation.userScrolled(position: view.scrollPosition, canScroll: view.canScroll)
        let feed = session.onOutput
        var received = false
        session.onOutput = { bytes in feed?(bytes); received = true }
        pty.emit("❯ 1. Yes\r\n  2. No\r\nEnter to select · ↑/↓ to navigate · Esc to cancel")
        await settle { received }
        // Past the scan delay: history on screen is not read as the live dialog.
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(presentation.dialogOpen)
        // No further output arrives; returning to the tail reads the screen again.
        presentation.jumpToTail()
        await settle { presentation.dialogOpen }
        coordinator.cancelScreenScan()
        presentation.rendererUnmounted()
    }

    func testDimTextOnTheEmptyPromptIsASuggestion() {
        let border = String(repeating: "─", count: 20)
        func cells(_ text: String, dim: Bool) -> [IOSTerminalSuggestion.Cell] {
            text.map { IOSTerminalSuggestion.Cell(character: $0, dim: dim) }
        }
        func read(_ rows: [String], prompt: [IOSTerminalSuggestion.Cell]) -> String? {
            IOSTerminalSuggestion.text(rows) { _ in prompt }
        }
        let rows = ["❯ Earlier prompt", "⏺ Done.", border, "❯ ja, dann aufs iPhone", border, "  Opus 5.5"]
        let suggestion = cells("❯ ", dim: false) + cells("ja, dann aufs iPhone", dim: true)
        XCTAssertEqual(read(rows, prompt: suggestion), "ja, dann aufs iPhone")
        // The cursor may repaint the first character without the dim attribute.
        let cursor = cells("❯ j", dim: false) + cells("a, dann aufs iPhone", dim: true)
        XCTAssertEqual(read(rows, prompt: cursor), "ja, dann aufs iPhone")
        // A typed draft and an empty prompt are not suggestions.
        XCTAssertNil(read(rows, prompt: cells("❯ ja, dann aufs iPhone", dim: false)))
        XCTAssertNil(read(["❯ ", border], prompt: cells("❯ ", dim: false)))
        // A dim caret row outside the input box (a sent prompt in the transcript) is not one.
        XCTAssertNil(read(["❯ ja", "⏺ Done."], prompt: cells("❯ ", dim: false) + cells("ja", dim: true)))

        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.screenChanged(rows, suggestion: "ja")
        XCTAssertEqual(presentation.suggestion, "ja")
        presentation.replayWillBegin()
        XCTAssertNil(presentation.suggestion)
    }

    func testRendererReadsClaudesDimSuggestionAndOffersTab() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        let border = String(repeating: "─", count: 30)
        // Claude Code's own bytes: the suggestion is SGR 2 right after the caret.
        pty.emit("⏺ Done.\r\n\(border)\r\n❯ \u{1b}[0m\u{1b}[2mpush und PR erstellen\u{1b}[0m\r\n\(border)\r\n  Opus 5.5")
        await settle { presentation.suggestion == "push und PR erstellen" }
        XCTAssertTrue(presentation.offersSuggestion)
        presentation.sendKey(.tab)
        XCTAssertEqual(pty.sent.last, Data("\t".utf8))
        // Accepted: the same text is now a plain draft.
        pty.emit("\u{1b}[2J\u{1b}[H\(border)\r\n❯ push und PR erstellen\r\n\(border)")
        await settle { presentation.suggestion == nil }
        XCTAssertFalse(presentation.offersSuggestion)
        coordinator.cancelScreenScan()
        presentation.rendererUnmounted()
    }

    func testPlainTextInTheInputBoxIsADraftToSubmit() {
        let border = String(repeating: "─", count: 20)
        func cells(_ text: String, dim: Bool) -> [IOSTerminalSuggestion.Cell] {
            text.map { IOSTerminalSuggestion.Cell(character: $0, dim: dim) }
        }
        func read(_ rows: [String], prompt: [IOSTerminalSuggestion.Cell]) -> String? {
            IOSTerminalSuggestion.draft(rows) { _ in prompt }
        }
        let rows = ["❯ Earlier prompt", "⏺ Done.", border, "❯ ja, starte den Build", border, "  Opus 5.5"]
        XCTAssertEqual(read(rows, prompt: cells("❯ ja, starte den Build", dim: false)), "ja, starte den Build")
        // A wrapped draft continues on indented rows above the bottom border.
        let wrapped = [border, "❯ ja, starte den", "  Build", border]
        XCTAssertEqual(read(wrapped, prompt: cells("❯ ja, starte den", dim: false)), "ja, starte den")
        // A dim suggestion and an empty prompt are not drafts.
        XCTAssertNil(read(rows, prompt: cells("❯ ", dim: false) + cells("ja, starte den Build", dim: true)))
        XCTAssertNil(read(rows, prompt: cells("❯ j", dim: false) + cells("a, starte den Build", dim: true)))
        XCTAssertNil(read([border, "❯ ", border], prompt: cells("❯ ", dim: false)))
        // A sent prompt in the transcript is not inside the input box.
        XCTAssertNil(read(["❯ ja", "⏺ Done.", border], prompt: cells("❯ ja", dim: false)))

        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.screenChanged(rows, draft: "ja")
        XCTAssertEqual(presentation.terminalDraft, "ja")
        presentation.replayWillBegin()
        XCTAssertNil(presentation.terminalDraft)
    }

    func testRendererReadsTheTerminalDraftAndOffersEnter() async {
        let pty = IOSFixturePTY()
        let session = TerminalSessionModel(sessionID: "fixture", reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: session, reply: { _ in })
        let coordinator = IOSTerminalHostView.Coordinator(model: presentation)
        let view = IOSWatchingTerminalView(frame: CGRect(x: 0, y: 0, width: 390, height: 400),
            font: .monospacedSystemFont(ofSize: 12, weight: .regular))
        view.terminalDelegate = coordinator
        coordinator.bind(view)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { session.phase == .live }
        let border = String(repeating: "─", count: 30)
        pty.emit("⏺ Done.\r\n\(border)\r\n❯ ja, starte den Build\r\n\(border)\r\n  Opus 5.5")
        await settle { presentation.terminalDraft == "ja, starte den Build" }
        XCTAssertTrue(presentation.offersSubmit)
        // A local draft has its own send button.
        session.promptText = "andere Antwort"
        XCTAssertFalse(presentation.offersSubmit)
        session.promptText = ""
        presentation.sendKey(.enter)
        XCTAssertEqual(pty.sent.last, Data("\r".utf8))
        // Sent: the input box is empty again.
        pty.emit("\u{1b}[2J\u{1b}[H\(border)\r\n❯ \r\n\(border)")
        await settle { presentation.terminalDraft == nil }
        XCTAssertFalse(presentation.offersSubmit)
        coordinator.cancelScreenScan()
        presentation.rendererUnmounted()
    }

    func testRenderFixtureImages() async throws {
        // SwiftUI ImageRenderer cannot draw a UIViewRepresentable. Inject text output
        // into the same production detail chrome; live UIKit feed is tested above.
        let directory = URL(fileURLWithPath: "/private/tmp/claude-501/-Users-kai-osthoff-githubrepos-shepherd/36c6a6cb-46a0-4781-99da-a39e745b0a43/scratchpad/ios-terminal")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let session = PreviewData.session(name: "iOS live terminal", prompt: "Mirror the mobile web session view. Keep the terminal live and the controls within reach.")
        let pty = IOSFixturePTY()
        let core = TerminalSessionModel(sessionID: session.id, reply: { _ in }, makeAttachment: { _, _ in pty })
        let presentation = IOSTerminalPresentation(session: core, reply: { _ in })
        presentation.rendererMounted(cols: 54, rows: 32)
        presentation.visibilityChanged(visible: true, active: true)
        pty.emit(.attached)
        await settle { core.phase == .live }
        defer { presentation.rendererUnmounted() }
        let detail = DetailModel(loaders: .stubbed())
        let output = VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: "$ shepherd session attach TASK-01").foregroundStyle(IOSTerminalStyle.muted)
            Text(verbatim: "⏺ Reading native session detail…\n\n  Sources/Sessions/SessionDetailView.swift\n  Sources/Terminal/IOSTerminalHostView.swift\n\n⏺ Live PTY connected\n  Following output at 54 × 32\n\n⏺ Building the iPhone terminal surface…")
            Spacer()
        }.font(.system(size: 12, design: .monospaced)).padding(12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(IOSTerminalStyle.background)
        for tab in [IOSSessionDetailTab.terminal, .info] {
            let view = IOSSessionDetailContent(session: session, model: detail, terminal: presentation,
                allowsInput: true, fontSize: .constant(12), surface: output, tab: tab, selectableText: false)
                .frame(width: 390, height: 760)
            let renderer = ImageRenderer(content: view)
            renderer.scale = 2
            let image = try XCTUnwrap(renderer.uiImage)
            try XCTUnwrap(image.pngData()).write(to: directory.appendingPathComponent("detail-\(tab).png"))
        }
        let large = IOSSessionDetailContent(session: session, model: detail, terminal: presentation,
            allowsInput: true, fontSize: .constant(12), surface: output, tab: .info, selectableText: false)
            .environment(\.dynamicTypeSize, .accessibility3).frame(width: 390, height: 760)
        let renderer = ImageRenderer(content: large)
        renderer.scale = 2
        try XCTUnwrap(renderer.uiImage?.pngData()).write(to: directory.appendingPathComponent("detail-info-large.png"))
        // An open Claude dialog swaps chips and reply draft for the key row.
        presentation.screenChanged(["❯ 1. Ganz entfernen (Recommended)", "Enter to select · ↑/↓ to navigate · Esc to cancel"])
        XCTAssertTrue(presentation.dialogOpen)
        let dialog = IOSSessionDetailContent(session: session, model: detail, terminal: presentation,
            allowsInput: true, fontSize: .constant(12), surface: output, tab: .terminal, selectableText: false)
            .frame(width: 390, height: 760)
        let dialogRenderer = ImageRenderer(content: dialog)
        dialogRenderer.scale = 2
        try XCTUnwrap(dialogRenderer.uiImage?.pngData()).write(to: directory.appendingPathComponent("detail-terminal-dialog.png"))
    }

    private func settle(_ condition: () -> Bool) async {
        let deadline = ContinuousClock.now + .seconds(2)
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        XCTAssertTrue(condition())
    }
}

@MainActor
private final class IOSReplyRecorder {
    var texts: [String] = []
    var fail = false
    var hold = false
    var pending: CheckedContinuation<Void, Never>?
    func send(_ text: String) async throws {
        texts.append(text)
        if hold { await withCheckedContinuation { pending = $0 } }
        if fail { throw ShepherdError.notFound }
    }
}
