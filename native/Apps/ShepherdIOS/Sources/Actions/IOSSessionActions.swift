import Foundation
import Observation
import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// One activation owns the commands shared by list and detail. No additional event
/// connection: action availability and recaps come from ActionsModel.
@MainActor
final class IOSSessionActions: AppExtension {
    private var states: [String: IOSSessionActionState] = [:]
    let continuationOutcome = ActionBarOutcome()
    private weak var app: AppModel?
    private var store: SessionStore?
    private let generation: Int
    private var pulseEvents: Task<Void, Never>?
    private var pruneWatcher: Task<Void, Never>?
    private var pruneSignal: AsyncStream<Void>.Continuation?
    var cachedSessionIDs: Set<String> { Set(states.keys) }

    init(store: SessionStore, app: AppModel) {
        self.store = store
        self.app = app
        generation = app.activationGeneration
        let events = store.events(includeMirrored: true)
        pulseEvents = Task { [weak self] in
            for await event in events {
                guard let self, self.store != nil else { return }
                self.applyPulseEvent(event)
            }
        }
        let (changes, signal) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
        pruneSignal = signal
        pruneWatcher = Task { [weak self, weak store, weak app] in
            var iterator = changes.makeAsyncIterator()
            while !Task.isCancelled {
                guard let self, let store, let app else { return }
                let retained = withObservationTracking {
                    var ids = Set(store.sessions.map(\.id))
                    if let selected = app.selectedSessionID { ids.insert(selected) }
                    // An archiving relaunch can remove its source before returning
                    // the replacement. Wake again when that command completes.
                    for (id, state) in self.states where state.busy { ids.insert(id) }
                    return ids
                } onChange: { signal.yield(()) }
                self.reconcile(keeping: retained)
                guard await iterator.next() != nil else { return }
            }
        }
    }

    func state(for session: Session) -> IOSSessionActionState {
        if let state = states[session.id] { return state }
        guard let store, let app, let actions = app.extension(ActionsModel.self),
              let merge = app.extension(MergeModel.self) else { preconditionFailure("Actions must be installed before presentation") }
        let id = session.id, generation = generation
        let state = IOSSessionActionState(operations: .live(store, isCurrent: { [weak app, weak store] in
                guard let app, let store else { return false }
                return app.store === store && app.activationGeneration == generation
            }), merge: merge,
            session: { [weak store] in store?.visibleSession(id: id) },
            actions: { [weak actions] in actions?.actions(for: $0) ?? [] },
            contextMenu: { [weak actions] in actions?.contextMenu(for: $0) ?? [] },
            git: { [weak app] in
                guard let app else { return nil }
                return MergeInputs.git(app)[id]
            },
            canWrite: { [weak app, weak store] in
                guard let app, let store else { return false }
                return app.store === store && app.activationGeneration == generation
                    && app.allowsTerminalInput && app.liveRequestAudit == nil
                    // A mirrored session's requests run on its machine (#4290): none while it is out of reach.
                    && (store.visibleSession(id: id) == nil || store.canOperateSession(id: id))
            },
            isSelected: { [weak app] in app?.selectedSessionID == id },
            isReviewing: { [weak app] in
                guard let app else { return true }
                return MergeInputs.reviewing(app, id)
            },
            canSelectReplacement: { [weak app, weak store] in
                app?.selectedSessionID == id || (app?.selectedSessionID == nil && store?.visibleSession(id: id) == nil)
            },
            resumeSucceeded: { [weak app] id in
                app?.extension(IOSTerminalController.self)?.resumeSucceeded(sessionID: id)
            },
            decommissioned: { [weak app] _ in app?.selectedSessionID = nil },
            reportContinuation: { [weak self] in self?.continuationOutcome.note = $0 },
            selectReplacement: { [weak self, weak app, weak store] response, note in
                guard let store, let result = Self.replacementSession(response, originalID: id, store: store) else { return }
                self?.state(for: result).outcome.note = note
                app?.selectedSessionID = result.id
            })
        states[id] = state
        pruneSignal?.yield(())
        return state
    }

    /// Replacement refresh already installed a snapshot plus buffered events: do not overwrite
    /// it with the older HTTP response, or resurrect an original removed in the meantime.
    /// A newly moved destination may arrive before its machine's session-new frame.
    static func replacementSession(_ response: Session, originalID: String, store: SessionStore) -> Session? {
        if response.id != originalID, store.visibleSession(id: response.id) == nil { store.acceptSession(response) }
        return store.visibleSession(id: response.id)
    }

    /// Only local sessions can start a restart, so only their failures land here.
    func applyPulseEvent(_ event: ServerEvent) {
        guard case .unknown(let name, let payload) = event.sessionPresentationEvent,
              name == "session:ci-restart-failed", let payload,
              let frame = try? JSONDecoder().decode(Components.Schemas.SessionCiRestartFailedEvent.self, from: payload),
              let session = store?.session(id: frame.id) else { return }
        state(for: session).applyPulseEvent(event)
    }

    private func reconcile(keeping ids: Set<String>) {
        for id in states.keys.filter({ !ids.contains($0) }) {
            states.removeValue(forKey: id)?.invalidate()
        }
    }

    func teardown() {
        pulseEvents?.cancel(); pulseEvents = nil
        pruneSignal?.finish(); pruneSignal = nil
        pruneWatcher?.cancel(); pruneWatcher = nil
        states.values.forEach { $0.invalidate() }
        states.removeAll()
        continuationOutcome.note = nil
        store = nil
        app = nil
    }
}

/// Injected commands use the same Kit wrappers as Mac. Tests cross this seam
/// without launching a server or writing to the operator's sessions.
@MainActor
struct IOSActionOperations {
    var stop: (String) async throws -> Void
    var resume: (String) async throws -> Void
    var ready: (String, Bool) async throws -> Void
    var rename: (String, String) async throws -> RenameResult
    var amend: (String, String, Bool) async throws -> AmendmentCreated
    var relaunch: (String, RelaunchRequest) async throws -> RelaunchResult
    var recap: (String) async throws -> RecapRegenerateResult
    var git: (String) async throws -> GitState?
    /// A nil method or branch deletion leaves that choice to the server's defaults.
    var merge: (String, MergeMethod?, Bool?, Components.Schemas.MergeConfirmation) async throws -> GitState
    var reviewPR: (String) async throws -> PrReviewResult
    var leftovers: (String) async throws -> ComposeLeftovers
    var closePR: (String) async throws -> GitState
    var archive: (String, [String]?) async throws -> Void
    /// The merge card's next-step steer (#3718): typed into the agent like a chat reply.
    var reply: (String, String) async throws -> Void = { _, _ in }
    /// The repo's autopilot default, for sessions without their own override.
    var repoAutopilot: (String) async throws -> Bool = { _ in false }
    /// The repo's `claudeShipStewardDefer` rule (#4146, iOS #4189).
    var repoStewardDefer: (String) async throws -> Bool = { _ in false }
    /// The repo's auto-address rule: whether a critic's findings are steered into the agent (#4289).
    var repoAutoAddress: (String) async throws -> Bool = { _ in false }
    /// "Hide for this session" for the artifact rows (#3879): server state, so it holds on every client.
    var hideArtifacts: (String) async throws -> Void = { _ in }

    var replace: (String, ComposeReplaceRequest) async throws -> Session = { _, _ in throw ShepherdError.cancelled }
    var move: (String, SessionMoveRequest) async throws -> SessionMoveResponse = { _, _ in throw ShepherdError.cancelled }
    var placement: (PlacementRequest) async throws -> PlacementPreview = { _ in .init(active: false) }

    var restartCi: (String, String) async throws -> Void = { _, _ in }
    var setAutopilot: (String, Bool) async throws -> Void = { _, _ in }
    var steerLog: (String) async throws -> [Components.Schemas.SteerLogEntry] = { _ in [] }

    static func live(_ store: SessionStore, isCurrent: @escaping () -> Bool = { true }) -> Self {
        let client = store.client
        return .init(stop: { try await store.interrupt(id: $0) },
            resume: { _ = try await client.resume(sessionID: $0) },
            ready: { try await client.setReadyToMerge(sessionID: $0, ready: $1) },
            rename: { try await client.rename(sessionID: $0, name: $1) },
            amend: { try await client.amend(sessionID: $0, text: $1, steer: $2) },
            relaunch: { try await client.relaunch(sessionID: $0, overrides: $1) },
            recap: { try await client.regenerateRecap(sessionID: $0) },
            git: { try await client.git(sessionID: $0) },
            merge: { try await client.mergePR(sessionID: $0, method: $1, deleteBranch: $2, confirm: $3) },
            reviewPR: { try await client.reviewPr(sessionID: $0) },
            leftovers: { try await client.sessionLeftovers(id: $0) },
            closePR: { try await client.closePR(sessionID: $0) },
            archive: { try await store.archive(id: $0, reap: $1) },
            reply: { try await client.replySession(id: $0, text: $1) },
            repoAutopilot: { try await client.getRepoConfig(repo: $0).autopilotEnabled },
            repoStewardDefer: { try await client.getRepoConfig(repo: $0).claudeShipStewardDefer },
            repoAutoAddress: { try await client.getRepoConfig(repo: $0).autoAddressEnabled },
            hideArtifacts: { try await store.hideArtifacts(id: $0) },
            replace: { id, choice in
                let session = try await client.replaceSessionAgent(id: id, choice: choice)
                // The POST succeeded. A failed reconciliation must not invite another replace.
                try? await store.refresh()
                return session
            }, move: { try await client.moveSession(id: $0, request: $1) },
            placement: { try await client.previewPlacement($0) },
            restartCi: { try await client.restartCiJob(sessionID: $0, job: $1) },
            setAutopilot: { id, enabled in
                let session = try await client.setSessionAutopilot(id: id, body: .value(enabled))
                // An activation that has stopped must not accept a late HTTP result.
                guard isCurrent() else { return }
                store.acceptSession(session)
            },
            steerLog: { try await client.steerLog(sessionID: $0) })
    }
}

/// What the PR choice in the decommission sheet does before the session is archived.
enum IOSDecommissionChoice: String, Identifiable {
    case keep, merge, close
    var id: String { rawValue }
}

/// The decommission sheet's facts, read fresh when it opens: what the session still runs, and
/// the PR as the server sees it now — the merge choice confirms exactly that revision.
struct IOSDecommissionDraft {
    var loaded = false
    var leftovers: [Components.Schemas.ComposeLeftover] = []
    var probesUnavailable = false
    var reap: Set<String> = []
    var git: GitState?
    /// The PR step already ran, so a retry after a failed archive only archives.
    var prSettled = false

    var asksAboutPR: Bool { !prSettled && git?.state.known == .open && git?.number != nil }
    /// Whether a held decommission still needs the sheet: a PR to settle or leftovers to pick.
    var asksForChoice: Bool { asksAboutPR || !leftovers.isEmpty }
    /// `DecommissionPrDialog.svelte`: keep and close always, merge only where the forge can.
    var choices: [IOSDecommissionChoice] {
        guard asksAboutPR else { return [.keep] }
        return MergeConfirmationRules.mergeAvailable(git) ? [.keep, .merge, .close] : [.keep, .close]
    }
}

@Observable
@MainActor
final class IOSSessionActionState {
    typealias SandboxProfile = Components.Schemas.SandboxProfile
    enum Sheet: String, Identifiable {
        case rename, amend, relaunch, relaunchTrusted, merge, decommission, continueWith
        var id: String { rawValue }
    }
    let command = SessionCommandState()
    let outcome = ActionBarOutcome()
    let mergeModel: MergeModel
    var sheet: Sheet?
    var name = ""
    var amendment = ""
    var steer = true
    var repo = ""
    var branch = ""
    var prompt = ""
    /// The relaunch sheet's sandbox pick; nil = the target repo's profile.
    var sandbox: SandboxProfile?
    /// The original's submitted sandbox choice the sheet was seeded with (nil = it inherited).
    private(set) var sandboxSeed: SandboxProfile?
    var method: MergeMethod?
    var deleteBranch = true
    var decommission = IOSDecommissionDraft()
    private(set) var continuation: ComposeActions?
    var continueOptions = ContinueWithOptions()
    private var continueLoaded = false
    private(set) var candidate: GitState?
    private(set) var presentedAt: Date?
    private var presentationRevision = 0
    private var invalidated = false
    private var mergeBusy = false
    /// A merge request is in flight (not just a confirmation being prepared).
    private(set) var merging = false
    private var mergeError: String?
    /// The next-step steer went out; the card says so briefly, then follows the git state again.
    private(set) var stepSent = false
    private var stepSentReset: Task<Void, Never>?
    /// `repoConfig.isAutopilotEnabled`: nil until the repo config is read.
    private(set) var repoAutopilot: Bool?
    /// `repoConfig.claudeShipStewardDeferOn`: false until the repo config is read.
    private(set) var repoStewardDefer = false
    /// `repoConfig.autoAddress`: false until the repo config is read, as on the web.
    private(set) var repoAutoAddress = false
    private var repoAutoAddressRequested = false
    private(set) var steerLog: [Components.Schemas.SteerLogEntry] = []
    var restartConfirmation: String?
    private var restarting: (job: String, at: Date)?
    private var restartRevision = 0
    private var steerReadRevision = 0
    private var repoAutopilotRequested = false
    private let operations: IOSActionOperations
    private let readSession: () -> Session?
    private let readActions: (Session) -> [SessionAction]
    private let readContextMenu: (Session) -> [SessionContextAction]
    private let readGit: () -> GitState?
    private let canWrite: () -> Bool
    private let isSelected: () -> Bool
    private let isReviewing: () -> Bool
    private let canSelectReplacement: () -> Bool
    private let selectReplacement: (Session, ActionNote?) -> Void
    private let reportContinuation: (ActionNote) -> Void
    private let resumeSucceeded: (String) -> Void
    private let decommissioned: (String) -> Void

    init(operations: IOSActionOperations, merge: MergeModel, session: @escaping () -> Session?,
         actions: @escaping (Session) -> [SessionAction],
         contextMenu: @escaping (Session) -> [SessionContextAction] = { _ in [] },
         git: @escaping () -> GitState? = { nil },
         canWrite: @escaping () -> Bool,
         isSelected: @escaping () -> Bool, isReviewing: @escaping () -> Bool = { false },
         canSelectReplacement: @escaping () -> Bool,
         resumeSucceeded: @escaping (String) -> Void = { _ in },
         decommissioned: @escaping (String) -> Void = { _ in },
         reportContinuation: @escaping (ActionNote) -> Void = { _ in },
         selectReplacement: @escaping (Session, ActionNote?) -> Void) {
        self.operations = operations; mergeModel = merge; readSession = session
        readActions = actions; readContextMenu = contextMenu; readGit = git; self.canWrite = canWrite; self.isSelected = isSelected
        self.resumeSucceeded = resumeSucceeded; self.decommissioned = decommissioned
        self.reportContinuation = reportContinuation
        self.isReviewing = isReviewing; self.canSelectReplacement = canSelectReplacement; self.selectReplacement = selectReplacement
    }

    /// The sheet, as seen by a host that presents only `kinds` (#4290): the mirrored detail splits
    /// its sheets between the Continue menu and the merge card, so one sheet never has two hosts.
    func sheetBinding(_ kinds: Set<Sheet>) -> Binding<Sheet?> {
        Binding(get: { self.sheet.flatMap { kinds.contains($0) ? $0 : nil } },
                set: { if $0 != nil || self.sheet.map(kinds.contains) == true { self.sheet = $0 } })
    }

    var allowsWrites: Bool { !invalidated && canWrite() }
    var busy: Bool { command.busy || mergeBusy || continuation?.busy == true }
    var actions: [SessionAction] {
        // Mirrored sessions gain Continue here; their other lifecycle commands stay unavailable.
        guard let session = readSession(), session.host == nil else { return [] }
        // The core's settled-session gate is shared; iOS also has the full Herd
        // git cache, so honor the web rail's open-PR-or-already-ready predicate.
        return readActions(session).filter {
            $0 != .toggleReady || session.readyToMerge || readGit()?.state.known == .open
        }
    }
    var swipeActions: [SessionAction] { Self.swipeActions(from: actions) }
    static func swipeActions(from actions: [SessionAction]) -> [SessionAction] {
        [.stop, .resume, .toggleReady].filter { actions.contains($0) }
    }
    var error: String? {
        command.message ?? mergeError ?? (sheet == .continueWith ? continuation?.error : nil)
    }

    static func label(_ action: SessionAction, session: Session) -> String {
        if action == .toggleReady {
            return L.t(session.readyToMerge ? "native_ios_actions_not_ready" : "native_ios_actions_ready")
        }
        return action.label(for: session)
    }

    func present(_ action: SessionAction) {
        guard allowsWrites, !busy, isSelected(), let session = readSession(), actions.contains(action) else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        switch action {
        case .rename: name = session.name; sheet = .rename
        case .amend: amendment = ""; steer = true; sheet = .amend
        case .relaunch:
            repo = session.repoPath; branch = session.baseBranch; prompt = session.prompt
            sandboxSeed = Self.submittedSandbox(session); sandbox = sandboxSeed; sheet = .relaunch
        default: break
        }
    }

    /// Web `UnitRow.relaunchTrustedAble`: only a session that actually ran confined has a sandbox
    /// to drop (legacy rows without a profile and Codex, which never runs confined, do not).
    static func offersRelaunchTrusted(_ session: Session, actions: [SessionAction]) -> Bool {
        actions.contains(.relaunch) && session.agentProvider != .codex
            && (session.sandboxApplied == .standard || session.sandboxApplied == .autonomous)
    }
    var canRelaunchTrusted: Bool {
        guard let session = readSession() else { return false }
        return Self.offersRelaunchTrusted(session, actions: actions)
    }
    /// The confirmation sheet is the explicit consent to run the replacement unconfined.
    func presentRelaunchTrusted() {
        guard allowsWrites, !busy, isSelected(), canRelaunchTrusted else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        sheet = .relaunchTrusted
    }

    /// The sandbox profile the operator submitted at launch (`launchMetadata.submittedChoices`),
    /// which a plain relaunch keeps server-side; nil when the task inherited its repo's profile.
    static func submittedSandbox(_ session: Session) -> SandboxProfile? {
        let choices = session.launchMetadata?.additionalProperties.value["submittedChoices"] as? [String: (any Sendable)?]
        return ((choices?["sandboxProfile"] ?? nil) as? String).flatMap(SandboxProfile.init(rawValue:))
    }

    func dismiss() {
        guard !busy else { return }
        presentationRevision &+= 1
        continuation?.teardown(); continuation = nil
        sheet = nil; candidate = nil; presentedAt = nil; decommission = IOSDecommissionDraft()
    }

    func detailDidDisappear() {
        // Preserve only an archiving relaunch's own nil-selection footprint.
        // Explicit navigation revokes the presentation even if a write is in flight.
        if !isSelected(), !canSelectReplacement() {
            presentationRevision &+= 1
            continuation?.teardown(); continuation = nil
            sheet = nil; candidate = nil; presentedAt = nil; decommission = IOSDecommissionDraft()
        } else if !busy { dismiss() }
    }

    func invalidate() {
        invalidated = true; presentationRevision &+= 1
        continuation?.teardown(); continuation = nil
        restartRevision &+= 1; steerReadRevision &+= 1
        restartConfirmation = nil; restarting = nil
        sheet = nil; candidate = nil; presentedAt = nil; outcome.note = nil; command.clear()
        decommission = IOSDecommissionDraft()
        mergeBusy = false; merging = false; mergeError = nil
        stepSentReset?.cancel(); stepSentReset = nil; stepSent = false
    }

    /// Inline writes stay on their own session even if the operator opens another
    /// card. Sheet completions additionally require the same selection/presentation.
    func execute(_ action: SessionAction) async {
        guard allowsWrites, !busy, let session = readSession(), actions.contains(action) else { return }
        mergeError = nil; outcome.note = nil
        let current = { self.allowsWrites && self.readSession()?.id == session.id }
        switch action {
        case .stop:
            let ok = await command.run({ try await operations.stop(session.id) },
                failureCopy: { _ in L.t("cardmenu_stop_failed", session.name) }, isCurrent: current)
            if ok { outcome.note = .success(L.t("cardmenu_stop_toast", session.name)) }
        case .resume, .toggleReady, .regenerateRecap:
            await outcome.run(action, session: session, command: command, operation: {
                switch action {
                case .resume: try await operations.resume(session.id)
                case .toggleReady: try await operations.ready(session.id, !session.readyToMerge)
                case .regenerateRecap:
                    let result = try await operations.recap(session.id)
                    guard result.ok, result.status.known != .error else {
                        throw ShepherdError.badRequest(L.t("recap_regenerate_failed"))
                    }
                default: break
                }
            }, failureCopy: { raw in
                switch action {
                case .resume: L.t("cardmenu_resume_failed", session.name)
                case .regenerateRecap: L.t("recap_regenerate_failed")
                default: L.t("native_actions_failed", raw)
                }
            }, isCurrent: current)
            if action == .resume, current(), error == nil, outcome.note?.tone == .success {
                resumeSucceeded(session.id)
            }
        case .rename, .amend, .relaunch: break
        }
    }

    var steerLogRefreshKey: String? {
        guard !invalidated, let session = readSession(), session.host == nil,
              session.status.known != .done, session.status.known != .archived else { return nil }
        return "\(session.id)|\(session.status.rawValue)|\(readGit()?.checks.rawValue ?? "")|\(readGit()?.headSha ?? "")"
    }

    func refreshSteers() async {
        guard let key = steerLogRefreshKey, let session = readSession() else { return }
        steerReadRevision &+= 1
        let revision = steerReadRevision
        guard let log = try? await operations.steerLog(session.id), !Task.isCancelled,
              !invalidated, revision == steerReadRevision, key == steerLogRefreshKey else { return }
        steerLog = log
    }

    func pulse(now: Date) -> IOSPulseKind? {
        guard !invalidated, !isReviewing(), let session = readSession() else { return nil }
        return IOSPulseActions.verdict(session: session, git: readGit(), steers: steerLog,
            nowMs: now.timeIntervalSince1970 * 1000)
    }

    var pulseAllowsWrites: Bool {
        guard allowsWrites, !busy, !isReviewing(), let session = readSession() else { return false }
        return session.host == nil && session.status.known != .blocked && session.status.known != .archived
    }

    func isRestarting(job: String, now: Date) -> Bool {
        guard let restarting, restarting.job == job,
              case .overdue(let current) = pulse(now: now), current.name == job else { return false }
        return now.timeIntervalSince(restarting.at) < 180
    }

    func updatePulse(now: Date) {
        if let restarting, !isRestarting(job: restarting.job, now: now) { self.restarting = nil }
        if let confirmation = restartConfirmation {
            if case .overdue(let job) = pulse(now: now), job.name == confirmation { return }
            restartConfirmation = nil
        }
    }

    func requestCiRestart(job: String, now: Date = .now) {
        guard pulseAllowsWrites, !isRestarting(job: job, now: now),
              case .overdue(let current) = pulse(now: now), current.name == job else { return }
        restartConfirmation = job
    }

    func confirmCiRestart(confirmedJob: String? = nil, now: Date = .now) async {
        guard let job = confirmedJob ?? restartConfirmation else { return }
        restartConfirmation = nil
        guard pulseAllowsWrites, !isRestarting(job: job, now: now), let session = readSession(),
              case .overdue(let current) = pulse(now: now), current.name == job else { return }
        restartRevision &+= 1
        let revision = restartRevision
        restarting = (job, now); mergeError = nil; outcome.note = nil
        var unsupported = false
        let ok = await command.run({
            do { try await operations.restartCi(session.id, job) }
            catch {
                if case ShepherdError.badRequest = error { unsupported = true }
                throw error
            }
        }, failureCopy: { _ in L.t(unsupported ? "pulseactions_rerun_unsupported" : "pulseactions_rerun_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id && self.restartRevision == revision })
        guard revision == restartRevision else { return }
        if ok { outcome.note = .success(L.t("pulseactions_rerun_started", IOSPulseActions.shortName(job))) }
        else { restarting = nil }
    }

    func takeOverPulse() async {
        guard pulseAllowsWrites, autopilot, case .looping = pulse(now: .now), let session = readSession() else { return }
        mergeError = nil; outcome.note = nil
        await command.run({ try await operations.setAutopilot(session.id, false) },
            failureCopy: { _ in L.t("session_autopilot_toggle_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id })
    }

    func stopPulse() async {
        guard pulseAllowsWrites, readSession()?.status.known == .running,
              case .looping = pulse(now: .now), let session = readSession() else { return }
        mergeError = nil; outcome.note = nil
        let ok = await command.run({ try await operations.stop(session.id) },
            failureCopy: { _ in L.t("pulseactions_stop_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id })
        if ok { outcome.note = .success(L.t("cardmenu_stop_toast", session.name)) }
    }

    func applyPulseEvent(_ event: ServerEvent) {
        guard !invalidated, case .unknown(let name, let payload) = event.sessionPresentationEvent,
              name == "session:ci-restart-failed", let payload,
              let frame = try? JSONDecoder().decode(Components.Schemas.SessionCiRestartFailedEvent.self, from: payload),
              let session = readSession(), frame.id == session.id else { return }
        let key: StaticString
        switch frame.reason.value1 {
        case .cancel: key = "toast_ci_restart_cancel_failed"
        case .rerun: key = "toast_ci_restart_rerun_failed"
        case nil: return
        }
        restartRevision &+= 1
        restarting = nil; restartConfirmation = nil
        command.clear(); outcome.note = nil; mergeError = L.t(key, session.name)
    }

    var canSubmit: Bool {
        guard allowsWrites, !busy, let session = readSession() else { return false }
        switch sheet {
        case .rename: return actions.contains(.rename) && RenameSubmission.validate(name, current: session.name)
        case .amend: return actions.contains(.amend) && AmendSubmission.validate(amendment)
        case .relaunch:
            return actions.contains(.relaunch) && !repo.isEmpty
                && !branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .relaunchTrusted: return canRelaunchTrusted
        case .continueWith, .merge, .decommission, nil: return false
        }
    }

    /// Absent fields inherit server-side, the sandbox included: an absent profile keeps the
    /// original's submitted choice, so only a changed pick is sent (the sheet offers the repo
    /// default only when that choice was already the default, since the Swift contract has no null).
    static func relaunchRequest(session: Session, repo: String, branch: String, prompt: String,
                                sandbox: SandboxProfile? = nil, seed: SandboxProfile? = nil) -> RelaunchRequest {
        .init(repoPath: repo == session.repoPath ? nil : repo,
            baseBranch: branch == session.baseBranch ? nil : branch, prompt: prompt == session.prompt ? nil : prompt,
            sandboxProfile: sandbox == seed ? nil : sandbox)
    }

    func submit() async {
        guard canSubmit, isSelected(), let session = readSession(), let sheet else { return }
        mergeError = nil
        let revision = presentationRevision
        let current = {
            self.allowsWrites && revision == self.presentationRevision && self.isSelected()
                && self.readSession()?.id == session.id
        }
        var note: ActionNote?
        var replacement: Session?
        var archived = false
        var thrown: (any Error)?
        let typedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let typedAmendment = amendment.trimmingCharacters(in: .whitespacesAndNewlines), alsoSteer = steer
        let overrides = sheet == .relaunchTrusted ? RelaunchRequest(sandboxProfile: .trusted)
            : Self.relaunchRequest(session: session, repo: repo, branch: branch, prompt: prompt,
                sandbox: sandbox, seed: sandboxSeed)
        let ok = await command.run({
            do {
                switch sheet {
                case .rename:
                    note = .success(RenameSubmission.note(for: try await operations.rename(session.id, typedName)))
                case .amend:
                    let result = try await operations.amend(session.id, typedAmendment, alsoSteer)
                    note = .success(alsoSteer ? AmendSubmission.note(steered: result.steered) : L.t("amend_recorded"))
                case .relaunch, .relaunchTrusted:
                    let result = try await operations.relaunch(session.id, overrides)
                    archived = result.archived; replacement = result.session
                    note = result.archived ? .success(L.t("relaunch_done", result.session.desig))
                        : .warning(L.t("relaunch_archive_failed"))
                case .continueWith, .merge, .decommission: return
                }
            } catch { thrown = error; throw error }
        }, failureCopy: { raw in
            switch sheet {
            case .rename: RenameSubmission.failureCopy(raw)
            case .amend: L.t("amend_failed")
            case .relaunch, .relaunchTrusted: ActionErrorCopy.relaunchFailure(thrown, fallback: raw)
            case .continueWith, .merge, .decommission: raw
            }
        }, isCurrent: {
            if sheet == .relaunch || sheet == .relaunchTrusted, archived {
                return self.allowsWrites && revision == self.presentationRevision && self.canSelectReplacement()
            }
            return current()
        })
        guard ok, let note else { return }
        self.sheet = nil
        if archived, let replacement { selectReplacement(replacement, note) }
        else { outcome.note = note }
    }

    var canDecommission: Bool {
        // A mirrored session archives on its machine (#4290); allowsWrites holds while it is connected.
        allowsWrites && readSession().map { $0.status.known != .archived } == true
    }

    /// Opens the sheet at once, then fills it from a fresh probe of leftovers and the PR. A failed
    /// probe never blocks: no leftovers is shown as "cannot detect", a failed PR read falls back
    /// to the herd's cached snapshot.
    func presentDecommission() {
        guard canDecommission, !busy, isSelected(), let session = readSession() else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        candidate = nil; presentedAt = nil
        decommission = IOSDecommissionDraft()
        sheet = .decommission
        let revision = presentationRevision
        Task { [weak self] in await self?.loadDecommission(session.id, revision: revision) }
    }

    private func loadDecommission(_ id: String, revision: Int) async {
        let draft = await probeDecommission(id)
        guard decommissionIsCurrent(revision) else { return }
        decommission = draft
        presentedAt = Date()
    }

    /// The hold is the confirmation: archive at once, keeping the PR and reaping nothing, unless
    /// the probe leaves a choice — an open PR or leftovers — which the sheet then asks for.
    func decommissionHeld() async {
        guard canDecommission, !busy, isSelected(), let session = readSession() else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        candidate = nil; presentedAt = nil
        decommission = IOSDecommissionDraft()
        let revision = presentationRevision
        var draft = IOSDecommissionDraft()
        // The probe runs inside the command so the whole hold reads as one busy decommission.
        let ok = await command.run({
            draft = await probeDecommission(session.id)
            guard !draft.asksForChoice else { return }
            try await operations.archive(session.id, nil)
        }, failureCopy: { L.t("native_archive_failed", $0) },
        isCurrent: { self.allowsWrites && revision == self.presentationRevision })
        guard ok else { return }
        if draft.asksForChoice {
            decommission = draft; sheet = .decommission; presentedAt = Date()
        } else if isSelected() {
            decommissioned(session.id)
        }
    }

    /// Leftovers and the PR as the server sees them now. A failed probe never blocks: no
    /// leftovers reads as "cannot detect", a failed PR read falls back to the herd's snapshot.
    private func probeDecommission(_ id: String) async -> IOSDecommissionDraft {
        async let listing = probeLeftovers(id)
        async let git = freshGit(id)
        let (found, fresh) = await (listing, git)
        var draft = IOSDecommissionDraft()
        draft.leftovers = found?.leftovers ?? []
        draft.probesUnavailable = found?.probesUnavailable ?? true
        draft.git = fresh ?? readGit()
        draft.loaded = true
        return draft
    }

    private func probeLeftovers(_ id: String) async -> ComposeLeftovers? { try? await operations.leftovers(id) }
    private func freshGit(_ id: String) async -> GitState? { try? await operations.git(id) }
    private func decommissionIsCurrent(_ revision: Int) -> Bool {
        allowsWrites && revision == presentationRevision && sheet == .decommission
    }

    func canConfirmDecommission(_ choice: IOSDecommissionChoice, now: Date = Date()) -> Bool {
        guard allowsWrites, !busy, isSelected(), sheet == .decommission, decommission.loaded,
              decommission.choices.contains(choice), readSession()?.status.known != .archived,
              let presentedAt, now.timeIntervalSince(presentedAt) >= 0.350 else { return false }
        return choice != .merge || !mergeModel.busy
    }

    /// `createDecommissionCommit` in `ui/src/lib/decommission-commit.ts`: the PR step first, then
    /// the archive. Once the PR step went through, a retry only archives.
    /// - Returns: whether the session was decommissioned.
    @discardableResult
    func confirmDecommission(_ choice: IOSDecommissionChoice, now: Date = Date()) async -> Bool {
        guard canConfirmDecommission(choice, now: now), let session = readSession() else { return false }
        let draft = decommission, revision = presentationRevision
        let reap = draft.reap.isEmpty ? nil : draft.reap.sorted()
        var mergeFailed = false
        // The archive removes the row, so currency is the presentation, not the session.
        let ok = await command.run({
            if !draft.prSettled {
                switch choice {
                case .close: _ = try await operations.closePR(session.id)
                case .merge:
                    guard let git = draft.git else { throw ShepherdError.cancelled }
                    do { _ = try await operations.merge(session.id, nil, true, MergeConfirmationRules.payload(git)) }
                    catch { mergeFailed = true; throw error }
                case .keep: break
                }
                if revision == presentationRevision { decommission.prSettled = true }
            }
            try await operations.archive(session.id, reap)
        }, failureCopy: { L.t("native_archive_failed", $0) },
        isCurrent: { self.allowsWrites && revision == self.presentationRevision })
        if ok {
            sheet = nil; presentedAt = nil; decommission = IOSDecommissionDraft()
            if isSelected() { decommissioned(session.id) }
            return true
        }
        if mergeFailed, decommissionIsCurrent(revision) {
            // A refused merge confirmation would be refused again: re-read the PR so a retry
            // carries the revision and responsibility the server reports now.
            decommission.loaded = false; presentedAt = nil
            let fresh = await freshGit(session.id)
            guard decommissionIsCurrent(revision) else { return false }
            decommission.git = fresh ?? readGit()
            decommission.loaded = true
            presentedAt = Date()
        }
        return false
    }

    func canMerge(_ session: Session, git: [String: GitState], reviewing: Bool) -> Bool {
        allowsWrites && session.status.known != .archived
            && !MergeRules.ready([session], git: git, reviewing: reviewing ? [session.id] : []).isEmpty
    }

    /// Always fetch a fresh stamped PR before presenting the confirmation.
    func prepareMerge() {
        guard allowsWrites, !busy, !mergeModel.busy, isSelected(), let session = readSession(), session.readyToMerge, !isReviewing(),
              session.status.known != .archived else { return }
        command.clear(); mergeError = nil; outcome.note = nil; candidate = nil; presentedAt = nil
        presentationRevision &+= 1
        let revision = presentationRevision
        performMerge(revision: revision, commit: { [weak self] (git: GitState?) in
            guard let self, self.allowsWrites, self.isSelected(), self.presentationRevision == revision else { return }
            guard self.readSession()?.readyToMerge == true, !self.isReviewing(),
                  let git, git.state.known == .open, git.number != nil else {
                self.outcome.note = .warning(L.t("native_merge_action_failed"))
                return
            }
            self.candidate = git
            self.method = nil
            self.deleteBranch = true
            self.presentedAt = Date()
            self.sheet = .merge
        }) {
            guard self.allowsWrites, self.isSelected(), self.presentationRevision == revision else { throw ShepherdError.cancelled }
            return try await self.operations.git(session.id)
        }
    }

    func canConfirmMerge(now: Date = Date()) -> Bool {
        guard allowsWrites, !busy, !mergeModel.busy, isSelected(), sheet == .merge, readSession()?.readyToMerge == true,
              !isReviewing(), readSession()?.status.known != .archived,
              let candidate, candidate.state.known == .open, candidate.number != nil,
              let presentedAt, now.timeIntervalSince(presentedAt) >= 0.350 else { return false }
        return candidate.mergeGate?.handoff == nil || candidate.mergeGate?.handoff?.known != nil
    }

    func confirmMerge(now: Date = Date()) {
        guard canConfirmMerge(now: now), let candidate, let session = readSession() else { return }
        let payload = MergeConfirmationRules.payload(candidate)
        let method = method, deleteBranch = deleteBranch, revision = presentationRevision
        presentedAt = nil // A confirmation is spent even when the server refuses it.
        performMerge(revision: revision, merges: true, commit: { [weak self] _ in
            guard let self, self.allowsWrites, self.isSelected(), self.presentationRevision == revision else { return }
            self.sheet = nil; self.candidate = nil
            self.outcome.note = .success(L.t("prbadge_merged_toast", String(candidate.number ?? 0)))
        }, failure: { [weak self] in
            guard let self, self.presentationRevision == revision else { return }
            self.sheet = nil; self.candidate = nil
        }) {
            guard self.allowsWrites, self.isSelected(), self.presentationRevision == revision,
                  self.readSession()?.readyToMerge == true, !self.isReviewing() else { throw ShepherdError.cancelled }
            return try await self.operations.merge(session.id, method, deleteBranch, payload)
        }
    }

    /// The merge card's hold (#3542): merges exactly the PR the card shows, without a sheet.
    /// Takeovers never qualify, they open the confirmation. Method and branch deletion are
    /// the server's defaults; the echoed revision lets the server refuse a drifted PR.
    func canHoldMerge(_ git: GitState?) -> Bool {
        guard allowsWrites, !busy, !mergeModel.busy, isSelected(), let session = readSession(), session.readyToMerge,
              !isReviewing(), session.status.known != .archived, let git, MergeRowRules.visible(git),
              !IOSMergeConfirmationFacts.isTakeover(git) else { return false }
        return MergeRowRules.kind(git, merging: false) == .ready
    }

    func holdMerge() {
        let git = readGit()
        guard canHoldMerge(git), let git, let session = readSession() else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        let revision = presentationRevision, payload = MergeConfirmationRules.payload(git)
        performMerge(revision: revision, merges: true, commit: { [weak self] _ in
            guard let self, self.allowsWrites, self.isSelected(), self.presentationRevision == revision else { return }
            self.outcome.note = .success(L.t("prbadge_merged_toast", String(git.number ?? 0)))
        }) {
            guard self.allowsWrites, self.isSelected(), self.presentationRevision == revision,
                  self.readSession()?.readyToMerge == true, !self.isReviewing() else { throw ShepherdError.cancelled }
            return try await self.operations.merge(session.id, nil, nil, payload)
        }
    }

    /// `doReview` in PrActionRow.svelte: a started review shows up as the critic fact,
    /// a skipped or refused one says so.
    func requestReview() async {
        guard allowsWrites, !busy, let session = readSession() else { return }
        mergeError = nil; outcome.note = nil
        var skipped = false
        let ok = await command.run({
            let result = try await operations.reviewPR(session.id)
            if result.status.known == .skipped { skipped = true }
            else if result.status.known != .started { throw ShepherdError.badRequest(L.t("gitrail_review_failed")) }
        }, failureCopy: { _ in L.t("gitrail_review_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id })
        if ok, skipped { outcome.note = .warning(L.t("gitrail_review_skipped")) }
    }

    /// "Hide for this session" (#3879, web `hideArtifacts`): the artifact card or row goes on
    /// every client until a new artifact arrives. A failure shows in the card.
    func hideArtifacts() async {
        guard allowsWrites, !busy, let session = readSession() else { return }
        mergeError = nil; outcome.note = nil
        let ok = await command.run({ try await operations.hideArtifacts(session.id) },
            failureCopy: { _ in L.t("artifactrow_hide_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id })
        if ok { outcome.note = .success(L.t("artifactrow_hidden_toast")) }
    }

    /// The session's effective autopilot: its own override, else the repo default. Like the web,
    /// a repo config that is not read (yet) counts as off.
    var autopilot: Bool {
        guard let session = readSession() else { return false }
        return session.autopilotEnabled ?? repoAutopilot ?? false
    }

    /// Reads the repo's Steward-defer rule (#4189). The card calls it when Steward starts watching
    /// the PR and on each new head, so a rule changed meanwhile shows on the next push.
    func loadRepoStewardDefer() async {
        // A mirrored session's repo path is its machine's checkout, unknown to this server (#4290).
        guard let session = readSession(), session.host == nil,
              let value = try? await operations.repoStewardDefer(session.repoPath),
              readSession()?.id == session.id else { return }
        repoStewardDefer = value
    }

    /// Reads the repo's auto-address rule once per session state, so tab switches send nothing new.
    func loadRepoAutoAddress() async {
        guard !repoAutoAddressRequested, let session = readSession() else { return }
        repoAutoAddressRequested = true
        guard let value = try? await operations.repoAutoAddress(session.repoPath) else {
            repoAutoAddressRequested = false
            return
        }
        if readSession()?.id == session.id { repoAutoAddress = value }
    }

    /// Reads the repo default once, only for a session that has no override of its own.
    func loadRepoAutopilot() async {
        guard !repoAutopilotRequested, let session = readSession(), session.host == nil,
              session.autopilotEnabled == nil else { return }
        repoAutopilotRequested = true
        if let value = try? await operations.repoAutopilot(session.repoPath) { repoAutopilot = value }
        else { repoAutopilotRequested = false }
    }

    /// `onStep` in PrActionRow.svelte: steers the agent once with the next step's text. A double
    /// tap sends once; a failure shows in the card and frees the button again.
    /// - Returns: whether the steer went out.
    @discardableResult
    func sendStep(_ action: MergeRowRules.NextAction, git: GitState, base: String) async -> Bool {
        guard allowsWrites, !busy, !stepSent, let session = readSession(),
              let text = MergeRowRules.steer(action, git: git, base: base) else { return false }
        mergeError = nil; outcome.note = nil
        let ok = await command.run({ try await operations.reply(session.id, text) },
            failureCopy: { _ in L.t("steerbar_send_failed") },
            isCurrent: { self.allowsWrites && self.readSession()?.id == session.id })
        guard ok else { return false }
        stepSent = true
        stepSentReset?.cancel()
        stepSentReset = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2.5))
            guard !Task.isCancelled else { return }
            self?.stepSent = false
        }
        return true
    }

    /// MergeModel still serializes all merge work. Only this session owns its
    /// progress/refusal; background snapshot failures belong to the overview.
    private func performMerge<Value: Sendable>(
        revision: Int,
        merges: Bool = false,
        commit: @escaping @MainActor (Value) -> Void,
        failure: @escaping @MainActor () -> Void = {},
        _ operation: @escaping @MainActor () async throws -> Value
    ) {
        guard !mergeModel.busy else { return }
        mergeBusy = true; merging = merges
        mergeModel.perform(commit: { [weak self] value in
            self?.mergeBusy = false; self?.merging = false
            commit(value)
        }, failure: { [weak self] in
            self?.mergeBusy = false; self?.merging = false
            failure()
        }) {
            do { return try await operation() }
            catch {
                if self.allowsWrites, self.isSelected(), self.presentationRevision == revision {
                    self.mergeError = ShepherdErrorCopy.message(error)
                }
                throw error
            }
        }
    }
}

extension IOSSessionActionState {
    var offersContinueWith: Bool {
        readSession().map { readContextMenu($0).contains(.replace) } ?? false
    }

    var canConfirmContinue: Bool {
        allowsWrites && !busy && isSelected() && sheet == .continueWith && offersContinueWith
            && continuation != nil
    }

    func presentContinueWith() {
        guard allowsWrites, !busy, isSelected(), offersContinueWith, let session = readSession() else { return }
        command.clear(); mergeError = nil; outcome.note = nil
        presentationRevision &+= 1
        continuation?.teardown()
        continuation = ComposeActions(provider: session.agentProvider ?? .claude)
        continueOptions = ContinueWithOptions(); continueLoaded = false
        sheet = .continueWith
    }

    /// A failed preview removes only machine choice; replacement stays available.
    func loadContinueWith() async {
        guard sheet == .continueWith, !continueLoaded, allowsWrites, isSelected(),
              let session = readSession(), let continuation else { return }
        continueLoaded = true
        guard ContinueWithOptions.canMove(session) else { return }
        let revision = presentationRevision
        await continuation.run(operation: {
            try? await operations.placement(.init(repoPath: session.repoPath))
        }, apply: { preview in
            continueOptions = ContinueWithOptions(session: session, preview: preview)
        }, isCurrent: {
            self.allowsWrites && self.isSelected() && self.sheet == .continueWith
                && revision == self.presentationRevision
        })
    }

    func confirmContinueWith() async {
        guard canConfirmContinue, let session = readSession(), let continuation else { return }
        let revision = presentationRevision
        let choice = continuation.replaceRequest
        let current = {
            self.allowsWrites && self.sheet == .continueWith && revision == self.presentationRevision
                && (self.isSelected() || self.canSelectReplacement())
        }
        if let target = continueOptions.target {
            let request = ContinueWithOptions.moveRequest(target: target, choice: choice)
            await continuation.run(operation: { try await operations.move(session.id, request) }, apply: { result in
                let note = ContinueWithCopy.moveNote(result, machine: target.name)
                self.sheet = nil
                if let moved = result.session { selectReplacement(moved, note) }
                else {
                    outcome.note = note
                    if let note { reportContinuation(note) }
                }
            }, isCurrent: current, failureCopy: {
                let message = ContinueWithCopy.moveFailure($0, machine: target.name)
                if ContinueWithCopy.isUncertain($0) {
                    // No second confirm: close the sheet and keep only the warning.
                    self.sheet = nil
                    self.outcome.note = .warning(message)
                    self.reportContinuation(.warning(message))
                } else if self.readSession() == nil { self.reportContinuation(.warning(message)) }
                return message
            })
        } else {
            await continuation.replace(id: session.id, choice: choice, operation: operations.replace, select: { result in
                self.sheet = nil
                selectReplacement(result, ContinueWithCopy.replaceNote(result))
            }, isCurrent: current, failureCopy: ContinueWithCopy.replaceFailure)
        }
    }
}
