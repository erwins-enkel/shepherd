import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// The connected machines' epic graphs, owned by one server activation. Their checkout paths
/// must never be sent to the coordinator's local epic routes.
@Observable
@MainActor
final class IOSRemoteEpics: AppExtension {
    private(set) var epics: [RemoteEpic] = []
    @ObservationIgnored private let read: () async throws -> [RemoteEpic]
    @ObservationIgnored private weak var app: AppModel?
    @ObservationIgnored private var activation: Int?
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var request = 0
    @ObservationIgnored private var refreshing = false
    @ObservationIgnored private var updates: [RemoteEpicsEvent] = []
    @ObservationIgnored private var eventTask: Task<Void, Never>?
    @ObservationIgnored private var watchTask: Task<Void, Never>?
    @ObservationIgnored private var readTask: Task<Void, Never>?
    @ObservationIgnored private var wake: AsyncStream<Void>.Continuation?

    init(read: @escaping () async throws -> [RemoteEpic]) { self.read = read }

    required convenience init(store: SessionStore, app: AppModel) {
        let client = store.client
        self.init(store: store, app: app, read: { try await client.remoteEpics() })
    }

    convenience init(store: SessionStore, app: AppModel, read: @escaping () async throws -> [RemoteEpic]) {
        self.init(read: read)
        self.app = app
        activation = app.activationGeneration
        let events = store.events(includeMirrored: true)
        eventTask = Task { [weak self] in
            for await event in events {
                guard let self, self.current, !Task.isCancelled else { return }
                self.receive(event.sessionPresentationEvent)
            }
        }
        let (stream, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        wake = signal
        watchTask = Task { [weak self, weak store] in
            guard let store else { return }
            var wasLive = store.connection == .live
            var iterator = stream.makeAsyncIterator()
            while let self, self.current, !Task.isCancelled {
                let connection = withObservationTracking { store.connection } onChange: { signal.yield(()) }
                let live = connection == .live
                if live && !wasLive { self.reload() }
                wasLive = live
                guard await iterator.next() != nil else { return }
            }
        }
        reload()
    }

    private var current: Bool { !stopped && activation == app?.activationGeneration }

    private func reload() {
        readTask?.cancel()
        readTask = Task { [weak self] in await self?.refresh() }
    }

    func refresh() async {
        guard current, !Task.isCancelled else { return }
        request &+= 1
        let mine = request
        refreshing = true
        updates = []
        defer { if mine == request { refreshing = false; updates = [] } }
        do {
            var loaded = try await read()
            guard current, mine == request, !Task.isCancelled else { return }
            // A frame arriving during GET is newer than its snapshot. Replay those replacements
            // so bootstrap/reconnect cannot resurrect removed epics or stale connection states.
            for update in updates { loaded = Self.applying(update, to: loaded) }
            epics = loaded
        } catch ShepherdError.transport(_) {
            // An unreachable coordinator keeps its last known graphs until the next live link.
        } catch {
            guard current, mine == request, !Task.isCancelled else { return }
            epics = []
        }
    }

    func receive(_ event: ServerEvent) {
        guard current, case .unknown("remote:epics", let payload) = event, let payload,
              let update = try? JSONDecoder().decode(RemoteEpicsEvent.self, from: payload) else { return }
        if refreshing { updates.append(update) }
        epics = Self.applying(update, to: epics)
    }

    /// Replace one machine in place, preserving other machines' order (web `applyRemoteEpics`).
    static func applying(_ event: RemoteEpicsEvent, to epics: [RemoteEpic]) -> [RemoteEpic] {
        let at = epics.firstIndex { $0.host.instanceId == event.instanceId }
        var others = epics.filter { $0.host.instanceId != event.instanceId }
        others.insert(contentsOf: event.epics.filter { $0.host.instanceId == event.instanceId },
            at: min(at ?? others.count, others.count))
        return others
    }

    func teardown() {
        stopped = true
        request &+= 1
        eventTask?.cancel(); eventTask = nil
        watchTask?.cancel(); watchTask = nil
        readTask?.cancel(); readTask = nil
        wake?.finish(); wake = nil
        updates = []
        epics = []
    }
}
