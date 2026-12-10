import Foundation
import Observation
import ShepherdAppCore
import ShepherdKit

/// Per-activation state: the owning AppModel supplies its client and validated mirrored events.
/// Mirrored writes use session routes forwarded by that coordinator to the owning machine.
@Observable
@MainActor
final class IOSGhGrants: AppExtension {
    typealias Request = Components.Schemas.GhPermissionRequest
    typealias Outcome = Components.Schemas.GhPermissionAnswer.OutcomePayload
    struct Operations {
        var snapshot: () async throws -> [String: Request]
        var answer: (String, Outcome) async throws -> Void
        var revoke: (String, String) async throws -> Void
        var refreshSessions: () async -> Void = {}
    }

    private(set) var requests: [String: Request] = [:]
    private(set) var errors: [String: String] = [:]
    private(set) var busy: Set<String> = []
    @ObservationIgnored private var operations: Operations
    @ObservationIgnored private var canWrite: (String) -> Bool
    @ObservationIgnored private var current: () -> Bool
    @ObservationIgnored private var stopped = false
    @ObservationIgnored private var revision = 0
    @ObservationIgnored private var activeReads = 0
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var pendingRefresh = false
    @ObservationIgnored private var eventsTask: Task<Void, Never>?
    @ObservationIgnored private var connectionTask: Task<Void, Never>?
    @ObservationIgnored private var connectionSignal: AsyncStream<Void>.Continuation?

    init(operations: Operations, canWrite: @escaping (String) -> Bool = { _ in true },
         current: @escaping () -> Bool = { true }) {
        self.operations = operations; self.canWrite = canWrite; self.current = current
    }

    convenience init(store: SessionStore, app: AppModel) {
        let activation = app.activationGeneration
        self.init(operations: .init(snapshot: { [weak store, weak app] in
            guard let store else { throw ShepherdError.cancelled }
            let client = store.client
            let local = try await client.ghPermissionRequests()
            return await store.mergingRemoteSnapshots(key: "gh-permission-requests", local: local,
                previous: app?.extension(IOSGhGrants.self)?.requests ?? [:]) {
                    try await client.ghPermissionRequests(host: $0)
                }
        }, answer: { try await store.client.answerGhPermissionRequest(sessionID: $0, outcome: $1) },
           revoke: { try await store.client.revokeGhGrant(sessionID: $0, permission: $1) },
           refreshSessions: { try? await store.refresh() }),
        canWrite: { [weak app, weak store] id in
            guard let app, let store else { return false }
            return app.store === store && app.activationGeneration == activation
                && app.allowsTerminalInput && app.liveRequestAudit == nil && store.canOperateSession(id: id)
        }, current: { [weak app, weak store] in
            guard let app, let store else { return false }
            return app.store === store && app.activationGeneration == activation
        })
        let events = store.events(includeMirrored: true)
        eventsTask = Task { [weak self] in
            for await event in events {
                guard let self, self.isCurrent, !Task.isCancelled else { return }
                self.receive(event)
            }
        }
        watchConnection { [weak store] in store?.connection }
        requestRefresh()
    }

    private var isCurrent: Bool { !stopped && current() }
    func allowsWrites(_ id: String) -> Bool { isCurrent && canWrite(id) }

    func refresh() async {
        guard isCurrent, !Task.isCancelled else { return }
        revision &+= 1
        let mine = revision
        activeReads += 1
        defer { activeReads -= 1 }
        do {
            let snapshot = try await operations.snapshot()
            guard isCurrent, mine == revision, !Task.isCancelled else { return }
            // An error belongs to the request that failed, not a replacement with the same session ID.
            errors = errors.filter { snapshot[$0.key] != nil && snapshot[$0.key]?.id == requests[$0.key]?.id }
            requests = snapshot
        } catch { /* Reconnection retries; keep the last authoritative event/snapshot. */ }
    }

    func requestRefresh() {
        guard isCurrent else { return }
        guard refreshTask == nil else { pendingRefresh = true; return }
        refreshTask = Task { [weak self] in
            guard let self else { return }
            repeat {
                self.pendingRefresh = false
                await self.refresh()
            } while self.pendingRefresh && self.isCurrent && !Task.isCancelled
            self.refreshTask = nil
        }
    }

    private func invalidateSnapshot() {
        revision &+= 1
        if activeReads > 0 { requestRefresh() }
    }

    func receive(_ event: ServerEvent) {
        guard isCurrent else { return }
        switch event.sessionPresentationEvent {
        case .sessionArchived(let frame):
            invalidateSnapshot()
            requests[frame.id] = nil; errors[frame.id] = nil
        case .unknown(let name, let payload):
            if name == "remote:sessions" { invalidateSnapshot(); requestRefresh(); return }
            guard name == "session:gh-permission-request", let payload,
                  let frame = try? JSONDecoder().decode(Components.Schemas.SessionGhPermissionRequestEvent.self, from: payload) else { return }
            invalidateSnapshot()
            requests[frame.id] = frame.request
            errors[frame.id] = nil
        default: break
        }
    }

    /// The UI passes the request it confirmed; a replaced request needs another explicit tap.
    func answer(sessionID: String, requestID: String, outcome: Outcome) async {
        guard allowsWrites(sessionID), !busy.contains(sessionID), requests[sessionID]?.id == requestID else { return }
        busy.insert(sessionID); errors[sessionID] = nil
        invalidateSnapshot()
        defer { busy.remove(sessionID) }
        do {
            try await operations.answer(sessionID, outcome)
            guard isCurrent else { return }
            invalidateSnapshot()
            if requests[sessionID]?.id == requestID { requests[sessionID] = nil }
            await operations.refreshSessions()
        } catch {
            guard isCurrent, requests[sessionID]?.id == requestID else { return }
            errors[sessionID] = Self.failure(error, fallback: "gh_grant_answer_failed")
        }
    }

    func revoke(sessionID: String, permission: String) async {
        guard allowsWrites(sessionID), !busy.contains(sessionID) else { return }
        busy.insert(sessionID); errors[sessionID] = nil
        defer { busy.remove(sessionID) }
        do {
            try await operations.revoke(sessionID, permission)
            guard isCurrent else { return }
            await operations.refreshSessions()
        } catch {
            guard isCurrent else { return }
            errors[sessionID] = Self.failure(error, fallback: "gh_grant_revoke_failed")
        }
    }

    static func failure(_ error: any Error, fallback: StaticString) -> String {
        switch error as? ShepherdError {
        case .badRequest(let text), .conflict(_, let text), .upstreamFailure(_, let text): return text
        case .serverFailure(_, let text): return text ?? L.t(fallback)
        default: return L.t(fallback)
        }
    }

    func watchConnection(_ read: @escaping () -> ConnectionState?) {
        connectionTask?.cancel(); connectionSignal?.finish()
        let (changes, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        connectionSignal = signal
        connectionTask = Task { [weak self] in
            var iterator = changes.makeAsyncIterator()
            var wasLive = false
            while !Task.isCancelled {
                guard let self, self.isCurrent else { return }
                let live = withObservationTracking { read() == .live } onChange: { signal.yield(()) }
                if live && !wasLive { self.requestRefresh() }
                wasLive = live
                guard await iterator.next() != nil else { return }
            }
        }
    }

    func teardown() {
        stopped = true; revision &+= 1
        eventsTask?.cancel(); eventsTask = nil
        connectionTask?.cancel(); connectionTask = nil
        connectionSignal?.finish(); connectionSignal = nil
        refreshTask?.cancel(); refreshTask = nil
        requests = [:]; errors = [:]
    }
}
