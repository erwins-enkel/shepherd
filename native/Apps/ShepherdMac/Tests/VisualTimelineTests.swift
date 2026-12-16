import AppKit
import SwiftUI
import Testing
@testable import Shepherd

@MainActor
struct VisualTimelineTests {
    private let start = 1_800_000_012_345

    @Test func ticksFollowCreationTimeAcrossBothBoundaries() {
        let clock = VisualCadence.elapsed(createdAt: start)
        for (age, next) in [(-100, 1_000), (0, 1_000), (999, 1_000), (1_000, 2_000),
                            (3_599_999, 3_600_000), (3_600_000, 3_660_000), (3_659_999, 3_660_000),
                            (86_399_999, 86_400_000), (86_400_000, 90_000_000), (90_000_001, 93_600_000)] {
            #expect(clock.next(after: start + age) == start + next)
            #expect(SessionRowContent.elapsed(start, now: start + next - 1)
                != SessionRowContent.elapsed(start, now: start + next))
        }
    }

    @Test func resumingAfterADaySkipsMissedTicks() {
        let clock = VisualCadence.elapsed(createdAt: start)
        let hidden = VisualSchedule(cadence: clock, paused: true)
        let date = Date(timeIntervalSince1970: Double(start) / 1_000)
        #expect(Array(hidden.entries(from: date, mode: .normal).prefix(2)) == [date])
        let shown = VisualSchedule(cadence: clock, paused: false)
        let resumed = date.addingTimeInterval(86_405)
        #expect(Array(shown.entries(from: resumed, mode: .normal).prefix(2))
            == [resumed, date.addingTimeInterval(90_000)])
    }

    @Test func powerCyclesLeaveVisibleWindowsRunning() {
        var policy = BatteryPromptPolicy()
        for _ in 0..<3 {
            policy.update(.battery)
            policy.keepRunning()
            #expect(policy.pausesVisuals(visible: false))
            #expect(!policy.pausesVisuals(visible: true))
            policy.update(.external)
            #expect(!policy.pausesVisuals(visible: false))
        }
    }

    @Test func showingAWindowImmediatelyRefreshesSlowClocks() throws {
        var rendered: Date?
        func clock(paused: Bool) -> some View {
            VisualTimeline(cadence: .periodic(3_600)) { context in
                let _ = rendered = context.date
                Text("Clock")
            }
            .environment(\.visualUpdatesPaused, paused)
        }
        let view = NSHostingView(rootView: clock(paused: true))
        let window = NSWindow(contentViewController: NSViewController())
        window.contentView = view
        view.layoutSubtreeIfNeeded()
        let previous = try #require(rendered)
        view.rootView = clock(paused: false)
        view.layoutSubtreeIfNeeded()
        #expect(try #require(rendered) > previous)
    }

    private final class Window: NSWindow {
        var shown = true
        var minimized = false
        override var isMiniaturized: Bool { minimized }
        override var occlusionState: NSWindow.OcclusionState { shown ? .visible : [] }
    }

    @Test func probeTracksOnlyItsCurrentWindow() async {
        let first = Window()
        let second = Window()
        let probe = WindowVisibilityProbe.Probe()
        var changes: [Bool] = []
        probe.changed = { changes.append($0) }
        first.contentView = probe
        await Task.yield()
        changes.removeAll()
        func notify(_ window: Window) {
            NotificationCenter.default.post(name: NSWindow.didChangeOcclusionStateNotification, object: window)
        }
        first.shown = false
        notify(first)
        notify(second)
        first.shown = true
        notify(first)
        #expect(changes == [false, true])
        second.contentView = probe
        await Task.yield()
        changes.removeAll()
        notify(first)
        second.minimized = true
        notify(second)
        second.minimized = false
        notify(second)
        #expect(changes == [false, true])
    }
}
