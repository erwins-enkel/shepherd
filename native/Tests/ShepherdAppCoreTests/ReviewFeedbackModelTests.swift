import Foundation
import Observation
import ShepherdKit
import Testing
@testable import ShepherdAppCore

@MainActor
@Suite(.timeLimit(.minutes(1)))
struct ReviewFeedbackModelTests {
    private typealias Pending = Components.Schemas.ReviewFeedbackPending

    private func settle(_ condition: () -> Bool) async -> Bool {
        let deadline = ContinuousClock.now.advanced(by: .seconds(5))
        while !condition(), ContinuousClock.now < deadline { await Task.yield() }
        return condition()
    }

    private func frame(_ id: String = "a", item: String? = "rc:1", paused: Bool = false) -> ServerEvent {
        let items = item.map { #"[{"id":"\#($0)","kind":"rc","author":"bot","isBot":true,"body":"Fix","createdAt":1,"status":"pending","sentAt":null}]"# } ?? "[]"
        return .unknown(name: "session:review-feedback", payload: Data("{\"id\":\"\(id)\",\"pending\":\(items),\"autoPaused\":\(paused)}".utf8))
    }

    @Test func mirroredSnapshotSeedsHostAndFailedHostReadKeepsEntries() async {
        var fail = false
        let model = ReviewFeedbackModel(read: { throw URLError(.notConnectedToInternet) },
            readRemote: { fail ? [:] : ["mac": ["a": Pending(items: [], autoPaused: true)]] })
        defer { model.teardown() }
        #expect(await settle { model.remote["mac"]?["a"] != nil })
        #expect(model.pending.isEmpty)
        fail = true
        await model.refresh()
        #expect(model.autoPaused(for: "a", host: "mac"))
        fail = false
        // A successful host snapshot replaces its old list, including event-only entries.
        let host = SessionHost(instanceId: "mac", name: "Mac", platform: .init(known: .macos))
        model.apply(.mirrored(host: host, event: frame("removed")))
        await model.refresh()
        #expect(model.remote["mac"]?["removed"] == nil)
    }

    @Test func mirroredFrameDuringReadWinsIncludingClear() async {
        let gate = FeedbackReadGate()
        let model = ReviewFeedbackModel(read: { [:] }, readRemote: { ["mac": await gate.read()] })
        defer { model.teardown() }
        #expect(await settle { gate.waiters.count == 1 })
        let host = SessionHost(instanceId: "mac", name: "Mac", platform: .init(known: .macos))
        model.apply(.mirrored(host: host, event: frame()))
        model.apply(.mirrored(host: host, event: frame("cleared", item: nil)))
        gate.release(["a": Pending(items: [], autoPaused: true),
                      "cleared": Pending(items: [], autoPaused: true),
                      "other": Pending(items: [], autoPaused: true)])
        #expect(await settle { model.autoPaused(for: "other", host: "mac") })
        #expect(model.items(for: "a", host: "mac").map(\.id) == ["rc:1"])
        #expect(model.remote["mac"]?["cleared"] == nil)
        #expect(model.pending.isEmpty)
    }

    @Test func remoteSessionsTriggersMirroredReread() async {
        var reads = 0
        let (events, signal) = AsyncStream<ServerEvent>.makeStream()
        let model = ReviewFeedbackModel(read: { [:] }, readRemote: {
            reads += 1
            return ["mac": ["a": Pending(items: [], autoPaused: reads > 1)]]
        }, events: events)
        defer { model.teardown(); signal.finish() }
        #expect(await settle { reads == 1 })
        signal.yield(.unknown(name: "remote:sessions", payload: Data("{}".utf8)))
        #expect(await settle { model.autoPaused(for: "a", host: "mac") })
        #expect(reads == 2)
    }

    @Test func bootstrapLoadsPending() async {
        let model = ReviewFeedbackModel(read: { ["a": Pending(items: [], autoPaused: true)] })
        defer { model.teardown() }
        #expect(await settle { model.autoPaused(for: "a") })
    }

    @Test func eventReplacesFullListAndEmptyUnpausedDropsEntry() {
        let model = ReviewFeedbackModel(read: { [:] }); defer { model.teardown() }
        model.apply(frame())
        model.apply(frame(item: "ic:2"))
        #expect(model.items(for: "a").map(\.id) == ["ic:2"])
        model.apply(frame(item: nil, paused: true))
        #expect(model.items(for: "a").isEmpty)
        #expect(model.autoPaused(for: "a"))
        model.apply(frame(item: nil))
        #expect(model.pending["a"] == nil)
    }

    @Test func reconnectReloadsOnEveryTransitionToLive() async {
        let box = FeedbackConnection()
        var reads = 0
        let model = ReviewFeedbackModel(read: { reads += 1; return [:] },
            connection: ConnectionSource(read: { box.state }, abandon: {}))
        defer { model.teardown() }
        #expect(await settle { reads == 1 })
        box.state = .live
        #expect(await settle { reads == 2 })
        box.state = .connecting
        #expect(await settle { model.observedConnection == .connecting })
        box.state = .live
        #expect(await settle { reads == 3 })
    }

    @Test func reconnectIsObservedWhileEarlierReadIsSuspended() async throws {
        let box = FeedbackConnection(), gate = FeedbackReadGate()
        let model = ReviewFeedbackModel(read: { await gate.read() },
            connection: ConnectionSource(read: { box.state }, abandon: {}))
        defer {
            model.teardown()
            while !gate.waiters.isEmpty { gate.release([:]) }
        }
        try #require(await settle { gate.waiters.count == 1 })
        gate.release([:])
        try #require(await settle { gate.completed == 1 })
        box.state = .live
        try #require(await settle { gate.waiters.count == 1 })
        box.state = .connecting
        // The watcher must re-arm even though the previous live transition is still reading.
        try #require(await settle { model.observedConnection == .connecting })
        box.state = .live
        try #require(await settle { gate.waiters.count == 2 })
        gate.release(["new": Pending(items: [], autoPaused: true)], index: 1)
        try #require(await settle { model.pending["new"] != nil })
        gate.release(["old": Pending(items: [], autoPaused: true)])
        try #require(await settle { gate.completed == 3 })
        #expect(model.pending["new"] != nil)
        #expect(model.pending["old"] == nil)
    }

    @Test func rapidReconnectReloadsWhenIntermediateStateIsCoalesced() async {
        let box = FeedbackConnection()
        box.state = .live
        var reads = 0
        let model = ReviewFeedbackModel(read: { reads += 1; return [:] },
            connection: ConnectionSource(read: { box.state }, abandon: {}))
        defer { model.teardown() }
        #expect(await settle { reads == 1 })
        // Both writes happen before the observer task can sample the intermediate state.
        box.state = .connecting
        box.state = .live
        #expect(await settle { reads == 2 })
    }

    @Test func mirroredIDsDoNotLeakIntoLocalSessions() {
        let model = ReviewFeedbackModel(read: { [:] }); defer { model.teardown() }
        let host = SessionHost(instanceId: "mac", name: "Mac", platform: .init(known: .macos))
        model.apply(.mirrored(host: host, event: frame()))
        #expect(model.items(for: "a").isEmpty, "A local session must never fall back to another machine's cache")
        #expect(model.items(for: "a", host: "mac").map(\.id) == ["rc:1"])
        let other = SessionHost(instanceId: "other", name: "Other", platform: .init(known: .macos))
        model.apply(.mirrored(host: other, event: frame(item: "ic:2")))
        #expect(model.items(for: "a", host: "other").map(\.id) == ["ic:2"])
        #expect(model.items(for: "a", host: "mac").map(\.id) == ["rc:1"])
        model.apply(frame(item: "local"))
        #expect(model.items(for: "a").map(\.id) == ["local"])
    }

    @Test func snapshotCannotOverwriteNewerEventOrResurrectClearedEntry() async {
        let gate = FeedbackReadGate()
        let model = ReviewFeedbackModel(read: { await gate.read() }); defer { model.teardown() }
        #expect(await settle { gate.waiters.count == 1 })
        model.apply(frame())
        model.apply(frame("cleared", item: nil))
        gate.release(["a": Pending(items: [], autoPaused: false), "cleared": Pending(items: [], autoPaused: true),
                      "other": Pending(items: [], autoPaused: true)])
        #expect(await settle { model.autoPaused(for: "other") })
        #expect(model.items(for: "a").map(\.id) == ["rc:1"])
        #expect(model.pending["cleared"] == nil)
    }

    @Test func olderSnapshotCannotOverwriteNewerRead() async {
        let gate = FeedbackReadGate()
        let model = ReviewFeedbackModel(read: { await gate.read() }); defer { model.teardown() }
        #expect(await settle { gate.waiters.count == 1 })
        let newer = Task { await model.refresh() }
        #expect(await settle { gate.waiters.count == 2 })
        gate.release(["new": Pending(items: [], autoPaused: true)], index: 1)
        await newer.value
        gate.release(["old": Pending(items: [], autoPaused: true)])
        #expect(await settle { gate.completed == 2 })
        #expect(model.pending["new"] != nil)
        #expect(model.pending["old"] == nil)
    }

    @Test func mirroredFrameSurvivesLocalRefreshAndTeardownFencesBufferedFrames() async {
        let (events, signal) = AsyncStream<ServerEvent>.makeStream()
        let model = ReviewFeedbackModel(read: { [:] }, events: events)
        let host = SessionHost(instanceId: "mac", name: "Mac", platform: .init(known: .macos))
        signal.yield(.mirrored(host: host, event: frame("remote")))
        #expect(await settle { model.items(for: "remote", host: "mac").count == 1 })
        await model.refresh()
        #expect(model.items(for: "remote", host: "mac").count == 1)
        signal.yield(.mirrored(host: host, event: frame("remote", item: nil)))
        #expect(await settle { model.items(for: "remote", host: "mac").isEmpty })
        signal.yield(frame())
        model.teardown()
        #expect(model.pending.isEmpty)
        #expect(model.remote.isEmpty)
        model.apply(frame())
        #expect(model.items(for: "a").isEmpty)
        signal.finish()
    }

    @Test func failedRefreshKeepsItemsAndLateReadAfterTeardownIsDropped() async {
        let gate = FeedbackReadGate()
        let model = ReviewFeedbackModel(read: { await gate.read() })
        #expect(await settle { gate.waiters.count == 1 })
        model.apply(frame())
        model.teardown()
        gate.release(["a": Pending(items: [], autoPaused: true)])
        #expect(await settle { gate.completed == 1 })
        #expect(model.pending.isEmpty)
        let failing = ReviewFeedbackModel(read: { throw URLError(.notConnectedToInternet) })
        defer { failing.teardown() }
        failing.apply(frame())
        await failing.refresh()
        #expect(failing.items(for: "a").count == 1)
    }
}

@MainActor @Observable
private final class FeedbackConnection { var state: ConnectionState = .connecting }

@MainActor
private final class FeedbackReadGate {
    var waiters: [CheckedContinuation<[String: Components.Schemas.ReviewFeedbackPending], Never>] = []
    var completed = 0
    func read() async -> [String: Components.Schemas.ReviewFeedbackPending] {
        let result = await withCheckedContinuation { waiters.append($0) }
        completed += 1
        return result
    }
    func release(_ value: [String: Components.Schemas.ReviewFeedbackPending], index: Int = 0) {
        waiters.remove(at: index).resume(returning: value)
    }
}
