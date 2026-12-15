import Foundation
import Observation
import ShepherdKit

/// The two authoritative snapshots; injected reads keep model tests off the network.
struct PlanReads: Sendable {
    var gates: @Sendable () async throws -> [String: PlanGate]
    var inflight: @Sendable () async throws -> [PlanGateInflightEntry]

    static func live(_ client: ShepherdClient) -> PlanReads {
        PlanReads(
            gates: { try await client.planGates() },
            inflight: { try await client.planGatesInflight() })
    }
}

/// Per-activation plan state. SessionStore remains the sole owner of Session and its phase.
/// Snapshots reconcile after reconnects; event changes invalidate older in-flight snapshots.
@Observable
@MainActor
public final class PlanModel: AppExtension {
    private static let MAX_ACTIVITY_LINES = 2
    /// An empty map is authoritative only after both bootstrap reads succeed.
    private(set) var hasLoadedSnapshot = false
    public private(set) var gates: [String: PlanGate] = [:]
    public private(set) var reviewing: Set<String> = []
    public private(set) var reviewerEnv: [String: ReviewerEnv] = [:]
    private(set) var activity: [String: [String]] = [:]
    public private(set) var openPlanTick: [String: Int] = [:]
    /// Suppresses a repeated /go while SessionStore still has a stale planning phase.
    /// Revocation or an explicit return to planning reopens the gate; executing keeps it shut.
    public private(set) var releasedGates: Set<String> = []

    @ObservationIgnored var reads: PlanReads
    @ObservationIgnored private weak var app: AppModel?
    @ObservationIgnored private weak var store: SessionStore?
    @ObservationIgnored private var activation: Int?
    @ObservationIgnored private var generation = 0
    /// Unlike snapshot generation, this stays stable across refreshes and event mutations.
    @ObservationIgnored private var lifecycle = 0
    @ObservationIgnored private var tornDown = false
    @ObservationIgnored private var activeRefreshes = 0
    @ObservationIgnored private var watcher: Task<Void, Never>?
    @ObservationIgnored private var connectionWatcher: Task<Void, Never>?
    @ObservationIgnored private var connectionSignal: AsyncStream<Void>.Continuation?
    @ObservationIgnored private var connectionWatcherToken = 0
    @ObservationIgnored private(set) var isWatchingConnection = false
    @ObservationIgnored private var refreshTask: Task<Void, Never>?
    @ObservationIgnored private var refreshPending = false

    var isSubscribed: Bool { watcher != nil }
    private var isActive: Bool { !tornDown && activation == app?.activationGeneration }

    public init(store: SessionStore, app: AppModel) {
        self.app = app
        self.store = store
        activation = app.activationGeneration
        reads = .live(store.client)
        subscribe(store)
        watchConnection { [weak store] in store?.connection }
        // Bootstrap uses the same collapsing queue as reconnects, including late registration.
        requestRefresh()
    }

    init(reads: PlanReads) {
        self.reads = reads
    }

    public func questionsUnanswered(_ id: String) -> Bool {
        PlanGateChip.questionsUnanswered(gates[id])
    }

    /// The plan half of rework-running.ts; HerdClassifier applies display-running.
    func isReworking(_ session: Session, now: Int = Int(Date.now.timeIntervalSince1970 * 1_000)) -> Bool {
        guard session.planPhase?.known == .planning, let gate = gates[session.id],
              gate.decision.known == .changesRequested, gate.dismissed != true else { return false }
        return PlanGateChip.stallStatus(gate, now: now) != .stalled
    }

    func canRelease(_ session: Session) -> Bool {
        !releasedGates.contains(session.id)
            && PlanGateChip.canRelease(session: session, gate: gates[session.id])
    }

    /// Called by the action owner only after /go returns true.
    func markReleased(_ id: String) {
        guard isActive else { return }
        releasedGates.insert(id)
    }

    public func openPlan(_ id: String) {
        guard isActive else { return }
        openPlanTick[id, default: 0] += 1
    }

    /// All-or-nothing reconciliation, like SidebarModel: a failed read preserves the last state.
    public func refresh() async {
        guard isActive, !Task.isCancelled else { return }
        let activationSnapshot = app?.activationGeneration
        generation &+= 1
        let mine = generation
        activeRefreshes += 1
        defer { activeRefreshes -= 1 }
        do {
            async let loadedGates = reads.gates()
            async let inflight = reads.inflight()
            var loaded = try await (loadedGates, inflight)
            if let store {
                let client = store.client
                loaded.0 = await store.mergingRemoteSnapshots(key: "plan-gates", local: loaded.0,
                    previous: gates) { try await client.planGates(host: $0) }
                let previous = Dictionary(uniqueKeysWithValues: reviewing.map { id in
                    (id, PlanGateInflightEntry(id: id, provider: (reviewerEnv[id]?.provider).flatMap { AgentProvider(rawValue: $0.rawValue) },
                        model: reviewerEnv[id]?.model, effort: reviewerEnv[id]?.effort))
                })
                let merged = await store.mergingRemoteSnapshots(key: "plan-inflight",
                    local: Dictionary(loaded.1.map { ($0.id, $0) }, uniquingKeysWith: { _, new in new }),
                    previous: previous) {
                    Dictionary(try await client.planGatesInflight(host: $0).map { ($0.id, $0) },
                        uniquingKeysWith: { _, new in new })
                }
                loaded.1 = Array(merged.values)
            }
            guard isActive, !Task.isCancelled, mine == generation,
                  activationSnapshot == app?.activationGeneration else { return }
            // Injected reads have the same validation boundary as the live client.
            for gate in loaded.0.values { try gate.validateVisualBlocks() }
            gates = loaded.0
            reviewing = Set(loaded.1.map(\.id))
            reviewerEnv = loaded.1.reduce(into: [:]) { result, entry in
                result[entry.id] = ReviewerEnv(
                    provider: entry.provider.map {
                        ReviewerProvider(value1: ReviewerProviderKnown(rawValue: $0.rawValue), value2: $0.rawValue)
                    }, model: entry.model, effort: entry.effort)
            }
            activity = [:]
            // A revoked or removed verdict no longer belongs to the released approval.
            releasedGates = releasedGates.filter { gates[$0]?.approved == true }
            pruneToLiveSessions()
            hasLoadedSnapshot = true
        } catch {
            guard isActive, mine == generation,
                  activationSnapshot == app?.activationGeneration else { return }
            Log.ui.debug("plan snapshot read failed: \(String(describing: error), privacy: .public)")
        }
    }

    /// Coalesce a burst into one trailing read. Event taps never await network work.
    func requestRefresh() {
        guard isActive else { return }
        guard refreshTask == nil else {
            refreshPending = true
            return
        }
        let token = lifecycle
        let activationSnapshot = app?.activationGeneration
        refreshTask = Task { [weak self] in
            guard let self else { return }
            repeat {
                guard self.isActive, self.lifecycle == token, !Task.isCancelled,
                      activationSnapshot == self.app?.activationGeneration else { return }
                self.refreshPending = false
                await self.refresh()
            } while self.refreshPending
            guard self.lifecycle == token,
                  activationSnapshot == self.app?.activationGeneration else { return }
            self.refreshTask = nil
        }
    }

    private func subscribe(_ store: SessionStore) {
        let frames = store.events(includeMirrored: true)
        let token = lifecycle
        let activationSnapshot = app?.activationGeneration
        watcher = Task { [weak self] in
            for await event in frames {
                guard let self, self.isActive, self.lifecycle == token, !Task.isCancelled,
                      activationSnapshot == self.app?.activationGeneration else { return }
                self.receive(event)
            }
        }
    }

    /// Decode only our generated schemas. A malformed frame cannot partially install a gate.
    func receive(_ event: ServerEvent) {
        guard isActive else { return }
        do {
            switch event.sessionPresentationEvent {
            case .unknown(let name, let payload):
                guard let payload else { return }
                switch name {
                case "remote:sessions":
                    pruneToLiveSessions()
                    requestRefresh()
                case "session:plangate":
                    let frame = try JSONDecoder().decode(SessionPlanGateEvent.self, from: payload)
                    try frame.gate?.validateVisualBlocks()
                    guard frame.gate != nil || frame.planPhase != nil else { return }
                    invalidateSnapshot()
                    if let gate = frame.gate {
                        gates[frame.id] = gate
                        if !gate.approved { releasedGates.remove(frame.id) }
                        applyReviewing(frame.id, false)
                    }
                    if let phase = frame.planPhase {
                        // Web patches Session.planPhase. Until S0 does that here, preserve
                        // execution suppression, including automatic releases on another client.
                        if phase.known == .planning { releasedGates.remove(frame.id) }
                        else { releasedGates.insert(frame.id) }
                    }
                case "session:plangate-reviewing":
                    let frame = try JSONDecoder().decode(SessionPlanGateReviewingEvent.self, from: payload)
                    invalidateSnapshot()
                    applyReviewing(frame.id, frame.reviewing, env: frame.env)
                case "session:plangate-activity":
                    let frame = try JSONDecoder().decode(SessionPlanGateActivityEvent.self, from: payload)
                    // Activity is absent from snapshots; do not restart HTTP reads for each line.
                    var feed = activity[frame.id] ?? []
                    guard feed.last != frame.summary else { return }
                    feed.append(frame.summary)
                    activity[frame.id] = Array(feed.suffix(Self.MAX_ACTIVITY_LINES))
                default: return
                }
            case .sessionNew(let session) where session.host != nil:
                requestRefresh()
            case .sessionArchived(let frame):
                invalidateSnapshot()
                gates[frame.id] = nil
                applyReviewing(frame.id, false)
                activity[frame.id] = nil
                releasedGates.remove(frame.id)
                openPlanTick[frame.id] = nil
                pruneToLiveSessions()
            default: return
            }
        } catch {
            Log.ui.debug("ignoring malformed plan event: \(String(describing: error), privacy: .public)")
        }
    }

    private func pruneToLiveSessions() {
        guard let store, store.hasLoadedSessions || !store.visibleSessions.isEmpty else { return } // Not bootstrapped yet.
        let live = Set(store.visibleSessions.map(\.id))
        gates = gates.filter { live.contains($0.key) }
        reviewing.formIntersection(live)
        reviewerEnv = reviewerEnv.filter { live.contains($0.key) }
        activity = activity.filter { live.contains($0.key) }
        openPlanTick = openPlanTick.filter { live.contains($0.key) }
        releasedGates.formIntersection(live)
    }

    private func invalidateSnapshot() {
        generation &+= 1
        if activeRefreshes > 0 { requestRefresh() }
    }

    private func applyReviewing(_ id: String, _ on: Bool, env: ReviewerEnv? = nil) {
        // Identity refresh precedes the transition guard, including redundant starts.
        if on {
            if let env { reviewerEnv[id] = env }
        } else {
            reviewerEnv[id] = nil
        }
        guard reviewing.contains(id) != on else { return }
        activity[id] = nil
        if on { reviewing.insert(id) } else { reviewing.remove(id) }
    }

    /// Observation wakes a finishable stream, never a bare continuation. Re-arming gives the
    /// replacement sole ownership of the watcher flag, even while the old task unwinds.
    func watchConnection(_ read: @escaping @MainActor () -> ConnectionState?) {
        guard isActive else { return }
        connectionSignal?.finish()
        connectionWatcher?.cancel()
        let (changes, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        connectionSignal = signal
        connectionWatcherToken &+= 1
        let token = connectionWatcherToken
        let life = lifecycle
        let activationSnapshot = app?.activationGeneration
        isWatchingConnection = true
        connectionWatcher = Task { [weak self] in
            defer {
                if self?.connectionWatcherToken == token { self?.isWatchingConnection = false }
            }
            var iterator = changes.makeAsyncIterator()
            var wasLive = false
            while !Task.isCancelled {
                do {
                    guard let self, self.isActive, self.lifecycle == life,
                          self.connectionWatcherToken == token,
                          activationSnapshot == self.app?.activationGeneration else { return }
                    let state = withObservationTracking {
                        read()
                    } onChange: {
                        signal.yield()
                    }
                    guard let state else { return }
                    let live = state == .live
                    if live && !wasLive { self.requestRefresh() }
                    wasLive = live
                }
                guard await iterator.next() != nil else { return }
                await Task.yield()
            }
        }
    }

    public func teardown() {
        tornDown = true
        hasLoadedSnapshot = false
        lifecycle &+= 1
        generation &+= 1
        watcher?.cancel()
        watcher = nil
        connectionSignal?.finish()
        connectionSignal = nil
        connectionWatcher?.cancel()
        connectionWatcher = nil
        refreshTask?.cancel()
        refreshTask = nil
        refreshPending = false
    }
}
