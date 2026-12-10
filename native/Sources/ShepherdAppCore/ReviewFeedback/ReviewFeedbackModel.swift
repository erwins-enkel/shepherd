import Foundation
import Observation
import ShepherdKit

/// Pending PR comments for iOS. Registered only by IOSLaunchEnvironment; Mac behaviour is
/// unchanged. Snapshots reconcile on connect/reconnect; each event replaces the full list.
@MainActor @Observable
public final class ReviewFeedbackModel: AppExtension {
    public private(set) var pending: [String: ReviewFeedbackPending] = [:]
    public private(set) var remote: [String: [String: ReviewFeedbackPending]] = [:]
    private(set) var observedConnection: ConnectionState?
    @ObservationIgnored private let read: @MainActor () async throws -> [String: ReviewFeedbackPending]
    @ObservationIgnored private let readRemote: @MainActor () async -> [String: [String: ReviewFeedbackPending]]
    @ObservationIgnored private var remoteEventIDs: [String: Set<String>] = [:]
    @ObservationIgnored private var tornDown = false
    @ObservationIgnored private var readSequence = 0
    @ObservationIgnored private var eventIDs: Set<String> = []
    @ObservationIgnored private var bootstrap: Task<Void, Never>?
    @ObservationIgnored private var tap: Task<Void, Never>?
    @ObservationIgnored private var watcher: Task<Void, Never>?
    @ObservationIgnored private var reconnectRead: Task<Void, Never>?
    @ObservationIgnored private var signal: AsyncStream<Void>.Continuation?

    public convenience init(store: SessionStore, app: AppModel) {
        self.init(read: { try await store.client.pendingReviewFeedback() },
            readRemote: {
                let hosts = Set(store.remoteSessions.filter {
                    $0.connection?.state.known == .connected
                }.compactMap { $0.host?.instanceId })
                let client = store.client
                return await withTaskGroup(of: (String, [String: ReviewFeedbackPending]?).self) { group in
                    for host in hosts {
                        group.addTask { (host, try? await client.pendingReviewFeedback(host: host)) }
                    }
                    var snapshots: [String: [String: ReviewFeedbackPending]] = [:]
                    for await (host, snapshot) in group { snapshots[host] = snapshot }
                    return snapshots
                }
            },
            connection: ConnectionSource(read: { [weak store] in store?.connection }, abandon: {}),
            events: store.events(includeMirrored: true))
    }

    init(read: @escaping @MainActor () async throws -> [String: ReviewFeedbackPending],
         readRemote: @escaping @MainActor () async -> [String: [String: ReviewFeedbackPending]] = { [:] },
         connection: ConnectionSource? = nil, events: AsyncStream<ServerEvent>? = nil) {
        self.read = read
        self.readRemote = readRemote
        if let events {
            tap = Task { [weak self] in
                for await event in events {
                    guard let self, !self.tornDown, !Task.isCancelled else { return }
                    self.apply(event)
                }
            }
        }
        if let connection { watch(connection) }
        bootstrap = Task { [weak self] in await self?.refresh() }
    }

    // A mirrored session's validated host is part of its identity. A local session must
    // never fall back to an old mirrored entry after its ownership changes.
    public func items(for id: String, host: String? = nil) -> [ReviewFeedbackItem] {
        entry(id, host: host)?.items ?? []
    }
    public func autoPaused(for id: String, host: String? = nil) -> Bool {
        entry(id, host: host)?.autoPaused ?? false
    }
    private func entry(_ id: String, host: String?) -> ReviewFeedbackPending? {
        if let host { return remote[host]?[id] }
        return pending[id]
    }

    func refresh() async {
        guard !tornDown, !Task.isCancelled else { return }
        readSequence &+= 1
        let sequence = readSequence
        eventIDs.removeAll()
        remoteEventIDs.removeAll()
        async let local: Void = refreshLocal(sequence: sequence)
        async let mirrored: Void = refreshRemote(sequence: sequence)
        _ = await (local, mirrored)
    }

    private func refreshRemote(sequence: Int) async {
        let snapshots = await readRemote()
        guard !tornDown, !Task.isCancelled, sequence == readSequence else { return }
        // Missing hosts represent failed reads and retain their previous entries. Successful
        // empty snapshots clear a host; relayed updates, including clears, always win.
        for (host, snapshot) in snapshots {
            var loaded = snapshot
            for id in remoteEventIDs[host] ?? [] { loaded[id] = remote[host]?[id] }
            remote[host] = loaded.isEmpty ? nil : loaded
        }
    }

    private func refreshLocal(sequence: Int) async {
        do {
            var loaded = try await read()
            guard !tornDown, !Task.isCancelled, sequence == readSequence else { return }
            // Preserve changes (including all-clears) made while the snapshot was in flight.
            for id in eventIDs { loaded[id] = pending[id] }
            pending = loaded
        } catch { /* Best effort: retain the last snapshot; events and reconnects recover. */ }
    }

    func apply(_ event: ServerEvent) {
        guard !tornDown else { return }
        if case .unknown("remote:sessions", _) = event.sessionPresentationEvent {
            bootstrap?.cancel()
            bootstrap = Task { [weak self] in await self?.refresh() }
            return
        }
        guard case .unknown(let name, let payload) = event.sessionPresentationEvent,
              name == "session:review-feedback", let payload,
              let frame = try? JSONDecoder().decode(Components.Schemas.SessionReviewFeedbackEvent.self, from: payload) else { return }
        let entry: ReviewFeedbackPending? = frame.pending.isEmpty && !frame.autoPaused
            ? nil : .init(items: frame.pending, autoPaused: frame.autoPaused)
        if case .mirrored(let host, _) = event {
            remoteEventIDs[host.instanceId, default: []].insert(frame.id)
            var entries = remote[host.instanceId] ?? [:]
            entries[frame.id] = entry
            remote[host.instanceId] = entries.isEmpty ? nil : entries
        } else { eventIDs.insert(frame.id); pending[frame.id] = entry }
    }

    private func watch(_ source: ConnectionSource) {
        observedConnection = source.read()
        let (changes, continuation) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        signal = continuation
        watcher = Task { [weak self] in
            var iterator = changes.makeAsyncIterator()
            var receivedChange = false
            while !Task.isCancelled {
                // Network reads run independently: a slow previous read must never prevent
                // this loop from observing and re-arming through the next reconnect.
                do {
                    guard let self, !self.tornDown else { return }
                    let latest = withObservationTracking { source.read() } onChange: { continuation.yield(()) }
                    guard let latest else { return }
                    // A single invalidation can span connecting → live before this task
                    // runs. Even an equal live sample must reconcile after a notification.
                    if latest != self.observedConnection || (receivedChange && latest == .live) {
                        self.observedConnection = latest
                        self.reconnectRead?.cancel()
                        if latest == .live {
                            self.reconnectRead = Task { [weak self] in await self?.refresh() }
                        } else {
                            // Fence snapshots from the connection that just went away.
                            self.readSequence &+= 1
                            self.bootstrap?.cancel()
                        }
                    }
                }
                guard await iterator.next() != nil else { return }
                receivedChange = true
            }
        }
    }

    public func teardown() {
        tornDown = true
        bootstrap?.cancel(); bootstrap = nil
        tap?.cancel(); tap = nil
        signal?.finish(); signal = nil
        watcher?.cancel(); watcher = nil
        reconnectRead?.cancel(); reconnectRead = nil
        pending.removeAll(); remote.removeAll(); eventIDs.removeAll(); remoteEventIDs.removeAll()
    }
}
