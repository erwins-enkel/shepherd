import AppKit
import SwiftUI

extension EnvironmentValues {
    @Entry var visualUpdatesPaused = false
}

/// One probe per main window. An inactive window may still be visible on another display.
struct WindowVisibilityProbe: NSViewRepresentable {
    @Binding var visible: Bool

    func makeNSView(context: Context) -> Probe {
        let view = Probe()
        view.changed = { visible = $0 }
        return view
    }

    func updateNSView(_ view: Probe, context: Context) {}

    final class Probe: NSView {
        var changed: ((Bool) -> Void)?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            let center = NotificationCenter.default
            center.removeObserver(self, name: NSWindow.didChangeOcclusionStateNotification, object: nil)
            guard let window else { return }
            center.addObserver(self, selector: #selector(updateVisibility),
                               name: NSWindow.didChangeOcclusionStateNotification, object: window)
            // Publish after SwiftUI has finished attaching the view.
            Task { @MainActor [weak self] in self?.updateVisibility() }
        }

        @objc private func updateVisibility() {
            guard let window else { return }
            changed?(window.occlusionState.contains(.visible) && !window.isMiniaturized)
        }
    }
}

enum VisualCadence: Equatable {
    case periodic(Int)
    case elapsed(createdAt: Int)

    func next(after now: Int) -> Int {
        switch self {
        case .periodic(let seconds): return now + seconds * 1_000
        case .elapsed(let start):
            let age = max(0, now - start)
            let step = age < 3_600_000 ? 1_000 : age < 86_400_000 ? 60_000 : 3_600_000
            return start + (age / step + 1) * step
        }
    }
}

struct VisualSchedule: TimelineSchedule {
    let cadence: VisualCadence
    let paused: Bool

    func entries(from startDate: Date, mode: Mode) -> some Sequence<Date> {
        sequence(first: startDate) { date in
            guard !paused else { return nil }
            let now = Int((date.timeIntervalSince1970 * 1_000).rounded())
            return Date(timeIntervalSince1970: Double(cadence.next(after: now)) / 1_000)
        }
    }
}

struct VisualTimeline<Content: View>: View {
    @Environment(\.visualUpdatesPaused) private var paused
    let cadence: VisualCadence
    @ViewBuilder let content: (TimelineViewDefaultContext) -> Content

    var body: some View {
        TimelineView(VisualSchedule(cadence: cadence, paused: paused), content: content)
    }
}
