import ShepherdAppCore
import SwiftTerm
import SwiftUI
import UIKit

/// A watching surface: tapping the emulator never summons a keyboard.
/// Text entry and control keys live in explicit controls below it.
final class IOSWatchingTerminalView: SwiftTerm.TerminalView, UIGestureRecognizerDelegate {
    var onUserScroll: (@MainActor (Double, Bool) -> Void)?
    /// Whether wheel input may reach the agent now: a live attachment that permits input.
    var canForwardWheel: (@MainActor () -> Bool)?
    /// Forwards wheel lines (positive reveals older output); false ends a coasting flick.
    var onWheel: (@MainActor (Int) -> Bool)?
    var onAgentScrollEnded: (@MainActor () -> Void)?
    /// Opens the select-text sheet; a long press does so unless herdr owns selection.
    var onSelectText: (@MainActor () -> Void)? {
        didSet {
            accessibilityCustomActions = onSelectText == nil ? nil : [
                UIAccessibilityCustomAction(name: L.t("viewport_select_text")) { [weak self] _ in
                    self?.onSelectText?()
                    return true
                },
            ]
        }
    }
    weak var cleanNavigator: CleanTerminalNavigator?
    var cleanOwnsScroll: Bool { cleanNavigator?.acceptsScroll == true }
    private var selectionPress: UILongPressGestureRecognizer?
    private var textPress: UILongPressGestureRecognizer?
    private var wheelPan: UIPanGestureRecognizer?
    private var wheel = IOSTerminalWheel(lineHeight: 1)
    private var momentum: Task<Void, Never>?
    override var canBecomeFirstResponder: Bool { false }

    /// Claude Code tracks the mouse and repaints its own scrolled transcript, so local
    /// history cannot move it.
    var agentOwnsScroll: Bool { getTerminal().mouseMode != .off }
    /// Vertical swipes then become wheel input for the agent, as on the web and Mac.
    /// Everything else keeps SwiftTerm's local scrolling.
    var forwardsSwipesToAgent: Bool { agentOwnsScroll && canForwardWheel?() == true }
    private var forwardsSwipes: Bool { cleanOwnsScroll || forwardsSwipesToAgent }

    /// The link under a point in view coordinates: an OSC 8 hyperlink (Claude Code's
    /// `PR #…` badge) or a bare URL. SwiftTerm resolves link taps only while the view is
    /// first responder, which this watching surface never becomes.
    func link(at point: CGPoint) -> String? {
        let terminal = getTerminal()
        let grid = getOptimalFrameSize()
        guard terminal.cols > 0, terminal.rows > 0, grid.width > 0, grid.height > 0,
              point.x >= 0, point.y >= 0 else { return nil }
        // View coordinates include the scroll offset, so the row indexes the whole buffer.
        let col = Int(point.x / (grid.width / CGFloat(terminal.cols)))
        let row = Int(point.y / (grid.height / CGFloat(terminal.rows)))
        guard col < terminal.cols else { return nil }
        return terminal.link(at: .buffer(SwiftTerm.Position(col: col, row: row)), mode: .explicitAndImplicit)
    }

    /// Touch locations include UIScrollView's bounds origin; navigation points are
    /// screen-relative cells clamped to the visible grid, never local scrollback rows.
    func gridPoint(at point: CGPoint) -> TerminalPoint {
        let terminal = getTerminal()
        let grid = getOptimalFrameSize()
        let height = max(1, grid.height / CGFloat(max(1, terminal.rows)))
        let width = max(1, grid.width / CGFloat(max(1, terminal.cols)))
        let row = Int(floor((point.y - bounds.minY) / height))
        let col = Int(floor((point.x - bounds.minX) / width))
        return TerminalPoint(row: min(max(0, terminal.rows - 1), max(0, row)),
            col: min(max(0, terminal.cols - 1), max(0, col)))
    }

    func highlight(anchor: TerminalPoint?, cursor: TerminalPoint?, top: Int) {
        guard let anchor, let cursor else { selection.selectNone(); return }
        let terminal = getTerminal()
        let forward = anchor.row < cursor.row || (anchor.row == cursor.row && anchor.col <= cursor.col)
        let start = forward ? anchor : cursor
        let end = forward ? cursor : anchor
        let first = max(top, start.row)
        let last = min(top + terminal.rows - 1, end.row)
        guard first <= last else { selection.selectNone(); return }
        let col = first == start.row ? start.col : 0
        let endCol = last == end.row ? end.col : terminal.cols - 1
        // SwiftTerm selection ends are exclusive; herdr's endpoints are inclusive.
        selection.setSelection(start: .init(col: col, row: terminal.buffer.yDisp + first - top),
            end: .init(col: endCol + 1, row: terminal.buffer.yDisp + last - top))
    }

    @objc private func selectionPressed(_ press: UILongPressGestureRecognizer) {
        guard cleanOwnsScroll else { return }
        let location = press.location(in: self)
        let point = gridPoint(at: location)
        let edge = location.y < bounds.minY ? 1 : location.y >= bounds.minY + getOptimalFrameSize().height ? -1 : 0
        switch press.state {
        case .began:
            stopWheelMomentum()
            cleanNavigator?.beginSelection(at: point)
        case .changed: cleanNavigator?.moveSelection(to: point, edge: edge)
        case .ended:
            cleanNavigator?.moveSelection(to: point, edge: edge)
            cleanNavigator?.endSelection()
        case .cancelled, .failed: cleanNavigator?.cancel()
        default: break
        }
    }

    @objc private func textPressed(_ press: UILongPressGestureRecognizer) {
        if press.state == .began { stopWheelMomentum(); onSelectText?() }
    }

    func installWheelScroll() {
        guard wheelPan == nil else { return }
        let pan = UIPanGestureRecognizer(target: self, action: #selector(wheelPanned(_:)))
        pan.maximumNumberOfTouches = 1
        addGestureRecognizer(pan)
        wheelPan = pan
        let textPress = UILongPressGestureRecognizer(target: self, action: #selector(textPressed(_:)))
        textPress.minimumPressDuration = 0.5
        addGestureRecognizer(textPress)
        self.textPress = textPress
        guard cleanNavigator != nil else { return }
        for recognizer in gestureRecognizers ?? [] where recognizer is UILongPressGestureRecognizer {
            recognizer.delegate = self
        }
        let press = UILongPressGestureRecognizer(target: self, action: #selector(selectionPressed(_:)))
        press.minimumPressDuration = 0.35
        press.delegate = self
        addGestureRecognizer(press)
        selectionPress = press
        pan.require(toFail: press)
    }

    /// A long-press drag belongs to selection even when the finger moves sideways.
    /// A normal swipe makes the press fail on movement and proceeds immediately.
    func requireSelectionToFail(_ recognizer: UIGestureRecognizer) {
        if let selectionPress { recognizer.require(toFail: selectionPress) }
    }

    /// One wheel report per line through SwiftTerm's encoder, so the app's chosen mouse
    /// protocol (SGR for Claude Code) is honoured. Reported at the grid centre.
    func sendWheel(lines: Int) {
        let terminal = getTerminal()
        let flags = terminal.encodeButton(button: lines > 0 ? 4 : 5, release: false,
            shift: false, meta: false, control: false)
        for _ in 0..<abs(lines) {
            terminal.sendEvent(buttonFlags: flags, x: terminal.cols / 2, y: terminal.rows / 2)
        }
    }

    func stopWheelMomentum() {
        momentum?.cancel()
        momentum = nil
        wheel.stop()
    }

    // SwiftTerm adds a mouse pan recognizer while the app tracks the mouse. With mouse
    // reporting off its handler does nothing, yet it still competes with scrolling.
    override func mouseModeChanged(source: SwiftTerm.Terminal) {
        guard source.mouseMode == .off else { return }
        // Cancel a drag in flight: the program that takes over must not receive wheel reports.
        if let wheelPan, wheelPan.state != .possible {
            wheelPan.isEnabled = false
            wheelPan.isEnabled = true
        }
        stopWheelMomentum()
        if !cleanOwnsScroll { onAgentScrollEnded?() }
    }

    override func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
        if recognizer === selectionPress { return cleanNavigator?.isEnabled == true }
        if recognizer === textPress { return cleanNavigator?.isEnabled != true && onSelectText != nil }
        // SwiftTerm's own press opens an edit menu this never-first-responder view cannot show.
        if recognizer is UILongPressGestureRecognizer { return false }
        if let wheelPan, recognizer === wheelPan {
            let velocity = wheelPan.velocity(in: self)
            return forwardsSwipes && abs(velocity.y) > abs(velocity.x)
        }
        if recognizer === panGestureRecognizer, forwardsSwipes { return false }
        return super.gestureRecognizerShouldBegin(recognizer)
    }

    // A fresh touch catches the coast, like grabbing a moving page.
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        stopWheelMomentum()
        super.touchesBegan(touches, with: event)
    }

    override func willMove(toWindow newWindow: UIWindow?) {
        super.willMove(toWindow: newWindow)
        if newWindow == nil { stopWheelMomentum(); cleanNavigator?.cancel() }
    }

    @objc private func wheelPanned(_ pan: UIPanGestureRecognizer) {
        switch pan.state {
        case .began:
            stopWheelMomentum()
            wheel = IOSTerminalWheel(lineHeight: font.lineHeight)
        case .changed:
            let lines = wheel.drag(by: pan.translation(in: self).y)
            pan.setTranslation(.zero, in: self)
            if lines != 0 { _ = onWheel?(lines) }
        case .ended:
            wheel.release(velocity: pan.velocity(in: self).y)
            coast()
        default:
            stopWheelMomentum()
        }
    }

    private func coast() {
        guard wheel.velocity != 0 else { return }
        momentum?.cancel()
        momentum = Task { @MainActor [weak self] in
            var last = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(16))
                guard !Task.isCancelled, let self else { return }
                let now = ContinuousClock.now
                let lines = self.wheel.coast(dt: (now - last) / .seconds(1))
                last = now
                guard let lines else { return }
                if lines != 0, self.onWheel?(lines) != true {
                    self.wheel.stop()
                    return
                }
            }
        }
    }

    override func accessibilityScroll(_ direction: UIAccessibilityScrollDirection) -> Bool {
        if forwardsSwipes {
            let page = getTerminal().rows
            switch direction {
            case .up, .previous: _ = onWheel?(page)
            case .down, .next: _ = onWheel?(-page)
            default: return false
            }
            UIAccessibility.post(notification: .pageScrolled, argument: nil)
            return true
        }
        guard canScroll else { return false }
        let scrolled = super.accessibilityScroll(direction)
        if scrolled {
            // SwiftTerm's contentOffset sync freezes history only for finger tracking.
            // VoiceOver has no tracking gesture: explicitly update its display row too.
            let maximumOffset = max(1, contentSize.height - bounds.height)
            scroll(toPosition: Double(contentOffset.y / maximumOffset))
            onUserScroll?(scrollPosition, canScroll)
        }
        return scrolled
    }
    override var contentOffset: CGPoint {
        didSet {
            if isTracking || isDecelerating {
                onUserScroll?(scrollPosition, canScroll)
            }
        }
    }
}

/// A horizontal swipe across the output. Vertical scrolling stays the emulator's.
enum IOSHorizontalPan: Equatable {
    case changed(CGFloat)
    case ended(translation: CGFloat, velocity: CGFloat)
    case cancelled
}

struct IOSTerminalHostView: UIViewRepresentable {
    let model: IOSTerminalPresentation
    let fontSize: Double
    var onHorizontalPan: (@MainActor (IOSHorizontalPan) -> Void)?
    var onDoubleTap: (@MainActor () -> Void)?

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeUIView(context: Context) -> IOSWatchingTerminalView {
        let view = IOSWatchingTerminalView(frame: .init(x: 0, y: 0, width: 390, height: 500),
            font: .monospacedSystemFont(ofSize: CGFloat(fontSize), weight: .regular))
        view.terminalDelegate = context.coordinator
        view.nativeBackgroundColor = IOSTerminalStyle.nativeBackground
        view.nativeForegroundColor = IOSTerminalStyle.nativeInk
        view.backgroundColor = IOSTerminalStyle.nativeBackground
        view.allowMouseReporting = false
        view.inputAccessoryView = nil
        view.accessibilityLabel = L.t("native_terminal_tab_title")
        view.accessibilityHint = L.t("native_ios_terminal_hint")
        view.accessibilityIdentifier = "terminal-view"
        context.coordinator.bind(view)
        context.coordinator.onHorizontalPan = onHorizontalPan
        context.coordinator.onDoubleTap = onDoubleTap
        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.doubleTapped))
        doubleTap.numberOfTapsRequired = 2
        doubleTap.delegate = context.coordinator
        context.coordinator.doubleTap = doubleTap
        view.addGestureRecognizer(doubleTap)
        // Waits out the double tap, so a focus toggle over a link never opens it.
        let linkTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.linkTapped(_:)))
        linkTap.require(toFail: doubleTap)
        linkTap.delegate = context.coordinator
        view.addGestureRecognizer(linkTap)
        let pan = UIPanGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.horizontalPan(_:)))
        pan.delegate = context.coordinator
        view.requireSelectionToFail(pan)
        view.addGestureRecognizer(pan)
        return view
    }

    func updateUIView(_ view: IOSWatchingTerminalView, context: Context) {
        context.coordinator.onHorizontalPan = onHorizontalPan
        context.coordinator.onDoubleTap = onDoubleTap
        if view.font.pointSize != CGFloat(fontSize) {
            view.font = .monospacedSystemFont(ofSize: CGFloat(fontSize), weight: .regular)
        }
    }

    static func dismantleUIView(_ view: IOSWatchingTerminalView, coordinator: Coordinator) {
        view.terminalDelegate = nil
        view.cleanNavigator = nil
        view.onUserScroll = nil
        view.canForwardWheel = nil
        view.onWheel = nil
        view.onAgentScrollEnded = nil
        view.onSelectText = nil
        view.stopWheelMomentum()
        coordinator.cancelScreenScan()
        coordinator.model.rendererUnmounted()
        view.updateUiClosed()
    }

    @MainActor
    final class Coordinator: NSObject, @MainActor TerminalViewDelegate, UIGestureRecognizerDelegate {
        let model: IOSTerminalPresentation
        var onHorizontalPan: (@MainActor (IOSHorizontalPan) -> Void)?
        var onDoubleTap: (@MainActor () -> Void)?
        weak var doubleTap: UITapGestureRecognizer?
        private var feedingOutput = false
        private var forwardingWheel = false
        private var screenScan: Task<Void, Never>?
        private var screenScanDeadline: ContinuousClock.Instant?

        @objc func doubleTapped() { onDoubleTap?() }

        @objc func linkTapped(_ tap: UITapGestureRecognizer) {
            guard let view = tap.view as? IOSWatchingTerminalView,
                  let link = view.link(at: tap.location(in: view)) else { return }
            requestOpenLink(source: view, link: link, params: [:])
        }

        @objc func horizontalPan(_ pan: UIPanGestureRecognizer) {
            let dx = pan.translation(in: pan.view).x
            switch pan.state {
            case .changed: onHorizontalPan?(.changed(dx))
            case .ended: onHorizontalPan?(.ended(translation: dx, velocity: pan.velocity(in: pan.view).x))
            case .cancelled, .failed: onHorizontalPan?(.cancelled)
            default: break
            }
        }

        /// Only a clearly sideways start is a swipe; anything else stays a scroll.
        /// A link tap may always begin.
        func gestureRecognizerShouldBegin(_ recognizer: UIGestureRecognizer) -> Bool {
            if recognizer === doubleTap { return onDoubleTap != nil }
            if recognizer is UITapGestureRecognizer { return true }
            guard onHorizontalPan != nil, let pan = recognizer as? UIPanGestureRecognizer else { return false }
            let velocity = pan.velocity(in: pan.view)
            return abs(velocity.x) > abs(velocity.y) * 1.5
        }

        func gestureRecognizer(_ recognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        init(model: IOSTerminalPresentation) { self.model = model }

        func bind(_ view: IOSWatchingTerminalView) {
            view.cleanNavigator = model.navigator
            // The scan pauses in history, so returning to the tail re-reads the screen: a dialog
            // painted (or answered) meanwhile sent no further output.
            view.onUserScroll = { [weak self, weak model, weak view] position, canScroll in
                model?.userScrolled(position: position, canScroll: canScroll)
                if let self, let view { self.scheduleScreenScan(view) }
            }
            view.canForwardWheel = { [weak model] in model?.canSendInput == true }
            view.onWheel = { [weak self, weak view] lines in
                guard let self, let view else { return false }
                return self.forwardWheel(view, lines: lines)
            }
            view.onAgentScrollEnded = { [weak model] in model?.resetAgentScroll() }
            view.onSelectText = { [weak model] in model?.openTextSelection() }
            model.readBufferText = { [weak view] in view.map { IOSTerminalTextSelection.text($0.getTerminal()) } ?? "" }
            view.installWheelScroll()
            model.scrollToTail = { [weak self, weak view] in
                guard let view else { return }
                view.scroll(toPosition: 1)
                self?.scheduleScreenScan(view)
            }
            model.session.onClear = { [weak view, weak model] in
                view?.getTerminal().resetToInitialState()
                model?.replayWillBegin()
                view?.scroll(toPosition: 1)
            }
            model.bindRenderer(output: { [weak self, weak view] bytes in
                guard let self, let view else { return }
                // SwiftTerm preserves its own userScrolling/yDisp while feeding output.
                // Forcing scroll-to-bottom here would fight finger tracking and momentum.
                self.feedingOutput = true
                view.feed(byteArray: ArraySlice(bytes))
                self.feedingOutput = false
                self.scheduleScreenScan(view)
            }, highlight: { [weak view] anchor, cursor, top in
                view?.highlight(anchor: anchor, cursor: cursor, top: top)
            })
            let terminal = view.getTerminal()
            model.rendererMounted(cols: terminal.cols, rows: terminal.rows)
        }

        /// Rows are read once output pauses, and at most half a second behind streaming output,
        /// so a repaint split across chunks cannot flicker the bottom bar.
        private func scheduleScreenScan(_ view: IOSWatchingTerminalView) {
            let now = ContinuousClock.now
            let deadline = screenScanDeadline ?? now + .milliseconds(500)
            screenScan?.cancel()
            guard now < deadline else {
                screenScanDeadline = nil
                scanScreen(view)
                return
            }
            screenScanDeadline = deadline
            let delay = min(.milliseconds(120), deadline - now)
            screenScan = Task { @MainActor [weak self, weak view] in
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled, let self, let view else { return }
                self.screenScanDeadline = nil
                self.scanScreen(view)
            }
        }

        func cancelScreenScan() {
            screenScan?.cancel()
            screenScan = nil
            screenScanDeadline = nil
        }

        private func scanScreen(_ view: IOSWatchingTerminalView) {
            // getLine is display-relative: local history on screen is not the live dialog.
            if !view.agentOwnsScroll, view.canScroll, view.scrollPosition < 1 { return }
            let terminal = view.getTerminal()
            let rows = (0..<terminal.rows).map {
                terminal.getLine(row: $0)?.translateToString(trimRight: true) ?? ""
            }
            let cells = { (row: Int) -> [IOSTerminalSuggestion.Cell] in
                guard let line = terminal.getLine(row: row) else { return [] }
                // A wide character's trailing cell has width 0 and carries no character.
                return (0..<line.count).map { line[$0] }.filter { $0.width > 0 }.map {
                    let character = $0.getCharacter()
                    return IOSTerminalSuggestion.Cell(character: character == "\0" ? " " : character,
                        dim: $0.attribute.style.contains(.dim))
                }
            }
            model.screenChanged(rows, suggestion: IOSTerminalSuggestion.text(rows, cells: cells),
                draft: IOSTerminalSuggestion.draft(rows, cells: cells))
        }

        func sizeChanged(source: SwiftTerm.TerminalView, newCols: Int, newRows: Int) {
            model.resize(cols: newCols, rows: newRows)
        }

        /// The one gesture that reaches the agent: it owns its transcript scroll while it
        /// tracks the mouse.
        private func forwardWheel(_ view: IOSWatchingTerminalView, lines: Int) -> Bool {
            if let navigator = model.navigator, navigator.acceptsScroll {
                guard model.canSendInput else { return false }
                navigator.scroll(lines: Double(lines))
                return lines > 0 || !model.followsTail
            }
            guard view.agentOwnsScroll, model.canSendInput else { return false }
            forwardingWheel = true
            view.sendWheel(lines: lines)
            forwardingWheel = false
            return model.agentScrolled(lines: lines)
        }

        func send(source: SwiftTerm.TerminalView, data: ArraySlice<UInt8>) {
            // Only emulator protocol replies and agent-owned wheel scrolling travel here.
            // Taps, selection and SwiftTerm's alternate-buffer pan-to-arrow translation
            // never send bytes.
            guard feedingOutput || forwardingWheel else { return }
            model.session.send(Data(data))
        }

        func scrolled(source: SwiftTerm.TerminalView, position: Double) {
            if source.isTracking || source.isDecelerating {
                model.userScrolled(position: position, canScroll: source.canScroll)
                if let view = source as? IOSWatchingTerminalView { scheduleScreenScan(view) }
            }
        }
        func requestOpenLink(source: SwiftTerm.TerminalView, link: String, params: [String: String]) {
            guard let url = URL(string: link), ["https", "http"].contains(url.scheme) else { return }
            UIApplication.shared.open(url)
        }
        func setTerminalTitle(source: SwiftTerm.TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: SwiftTerm.TerminalView, directory: String?) {}
        func bell(source: SwiftTerm.TerminalView) {}
        func clipboardCopy(source: SwiftTerm.TerminalView, content: Data) {}
        func rangeChanged(source: SwiftTerm.TerminalView, startY: Int, endY: Int) {}
        func iTermContent(source: SwiftTerm.TerminalView, content: ArraySlice<UInt8>) {}
    }
}
