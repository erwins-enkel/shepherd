import Foundation
import Observation
import ShepherdKit
import ShepherdAppCore

@MainActor @Observable
final class IOSEpicControl {
    let group: IOSMergedSessionPresentation.EpicGroup
    let owner: AppModel
    private weak var directory: IOSEpicDirectory?
    private let activation: Int
    private let store: SessionStore?
    @ObservationIgnored private let readLeader: (ShepherdClient, String) async throws -> Int?
    @ObservationIgnored private let write: (ShepherdClient, String, Int, Components.Schemas.EpicRunPatch, Bool) async throws -> Epic
    @ObservationIgnored private let approveNext: (ShepherdClient, String, Int) async throws -> Epic
    @ObservationIgnored private let readMachines: (ShepherdClient, String) async throws -> [SessionHost]
    @ObservationIgnored private let readDrain: (ShepherdClient, String) async throws -> DrainStatus?
    @ObservationIgnored private let release: (ShepherdClient, String, Int) async throws -> Void
    @ObservationIgnored private let overrideBase: (ShepherdClient, String, Int, IOSEpicHold.BaseOverride) async throws -> Void
    @ObservationIgnored private let reworkBase: (ShepherdClient, String, Int) async throws -> Void
    @ObservationIgnored private let overrideBootstrap: (ShepherdClient, String) async throws -> Void
    @ObservationIgnored private let readAutoFix: (ShepherdClient, String, Int) async throws -> EpicAutoBlockers
    @ObservationIgnored private let applyAutoFix: (ShepherdClient, String, Int, EpicAutoFixAction) async throws -> EpicAutoFixOutcome
    /// Bumped by every auto-fix read and write, so a late answer never overwrites a newer model.
    @ObservationIgnored private var autoFixSeq = 0
    /// The drain hold the auto-fix model was last read for; a different one reads it again.
    @ObservationIgnored private var autoFixHold: String?
    var busy = false
    /// #4344: the drain hold this epic's run sits on, with its scope and way out; nil without one.
    var hold: IOSEpicHold?
    /// #4025: the child whose drain claim holds this running epic although no session or PR owns
    /// it — the run reads as paused until the claim goes.
    var orphanedClaim: Int? { hold?.claim }
    var error: String?
    var leader: Int?
    /// The machines the epic's children can be pinned to, this one first; empty while none other
    /// is connected (the placement preview is inactive then) or before it answered.
    var machines: [SessionHost] = []
    /// #4340: what keeps the children from starting unattended and the server's ways out; nil
    /// until read (a failed read keeps the known model).
    var autoFix: EpicAutoBlockers?
    /// The way the operator picked; nil follows the server's preselection.
    var autoFixPick: String?
    /// The fix applied here, until Undo.
    var autoFixApplied: IOSEpicAppliedFix?
    var autoFixError: String?
    /// #4343: the drain's sandbox, CLI or host hold on THIS epic (repo and parent match); nil
    /// otherwise. The list row names it and opens the same fix as the detail.
    var halt: IOSEpicHalt?
    private var pendingStart: Components.Schemas.EpicRunPatch?
    var current: Bool { owner.activationGeneration == activation && owner.store === store && store != nil && owner.activeProfile?.id == group.profile.id }
    var writable: Bool { current && owner.liveRequestAudit == nil }
    var digest: EpicDigest? { directory?.digest(group, owner: owner) }
    /// The epic's repo as the child detail names it: the repo list's slug, else a member's.
    var repoLabel: String {
        IOSEpicPolicy.repoLabel(slug: store?.repos.first { $0.path == group.repoPath }?.remoteSlug
            ?? group.rows.lazy.compactMap(\.session.remoteSlug).first { !$0.isEmpty }, name: group.repoName)
    }

    init(group: IOSMergedSessionPresentation.EpicGroup, owner: AppModel, directory: IOSEpicDirectory,
         readLeader: @escaping (ShepherdClient, String) async throws -> Int? = { client, path in
             try await client.listDrain().first { $0.repoPath == path }?.runSummary?.leadingEpic
         }, write: @escaping (ShepherdClient, String, Int, Components.Schemas.EpicRunPatch, Bool) async throws -> Epic = {
             try await $0.updateEpic(repoPath: $1, parent: $2, patch: $3, requeueLeader: $4)
         }, approveNext: @escaping (ShepherdClient, String, Int) async throws -> Epic = {
             try await $0.approveEpicNext(repoPath: $1, parent: $2)
         }, readMachines: @escaping (ShepherdClient, String) async throws -> [SessionHost] = {
             // A native token cannot list remote instances; the placement preview names them.
             try await $0.previewPlacement(.init(repoPath: $1)).machines ?? []
         }, readDrain: @escaping (ShepherdClient, String) async throws -> DrainStatus? = { client, path in
             try await client.listDrain().first { $0.repoPath == path }
         }, release: @escaping (ShepherdClient, String, Int) async throws -> Void = {
             try await $0.releaseDrainClaim(repo: $1, number: $2)
         }, overrideBase: @escaping (ShepherdClient, String, Int, IOSEpicHold.BaseOverride) async throws -> Void = {
             try await $0.overrideEpicBaseHold(repoPath: $1, parent: $2, kind: $3 == .base ? .base : .predecessor)
         }, reworkBase: @escaping (ShepherdClient, String, Int) async throws -> Void = {
             try await $0.reworkEpicBase(repoPath: $1, parent: $2)
         }, overrideBootstrap: @escaping (ShepherdClient, String) async throws -> Void = {
             try await $0.overrideRepoBootstrap(repoPath: $1, on: true)
         }, readAutoFix: @escaping (ShepherdClient, String, Int) async throws -> EpicAutoBlockers = {
             try await $0.epicAutoFix(repoPath: $1, parent: $2)
         }, applyAutoFix: @escaping (ShepherdClient, String, Int, EpicAutoFixAction) async throws -> EpicAutoFixOutcome = {
             try await $0.applyEpicAutoFix(repoPath: $1, parent: $2, $3)
         }) {
        self.group = group; self.owner = owner; self.directory = directory
        activation = owner.activationGeneration; store = owner.store
        self.readLeader = readLeader; self.write = write; self.approveNext = approveNext
        self.readMachines = readMachines; self.readDrain = readDrain; self.release = release
        self.overrideBase = overrideBase; self.reworkBase = reworkBase; self.overrideBootstrap = overrideBootstrap
        self.readAutoFix = readAutoFix; self.applyAutoFix = applyAutoFix
    }
    func loadMachines() async {
        guard current, let store else { return }
        // A server without the machine choice, or a failed read, offers no picker: nothing changes.
        let value = (try? await readMachines(store.client, group.repoPath)) ?? []
        if current { machines = value }
    }
    func load() async {
        guard current, !busy else { return }
        busy = true; error = nil
        defer { busy = false }
        do { try await directory?.loadDetail(group, owner: owner) }
        catch { if current { self.error = L.t("native_ios_epic_load_failed") } }
        await loadHold()
        await loadAutoFix()
    }
    /// Reads the auto-fix model — alike for a leading, queued or not-started epic. A failed read
    /// keeps the known model; the next hold change or presentation reads again.
    func loadAutoFix() async {
        guard current, let store else { return }
        autoFixSeq += 1
        let seq = autoFixSeq
        guard let value = try? await readAutoFix(store.client, group.repoPath, group.parentNumber),
              current, seq == autoFixSeq else { return }
        autoFix = value
    }
    /// Applies one way the server offers enabled. A 409 means the model moved on: it is read again.
    func applyFix(_ id: String) async {
        guard writable, !busy, let store,
              let option = autoFix?.options.first(where: { $0.id.raw == id && $0.enabled }) else { return }
        busy = true; autoFixError = nil; autoFixSeq += 1
        defer { busy = false }
        do {
            let outcome = try await applyAutoFix(store.client, group.repoPath, group.parentNumber, .option(id))
            guard current else { return }
            autoFix = outcome.blockers; autoFixPick = nil
            autoFixApplied = .init(summary: IOSEpicAutoFixCopy.confirm(option.changes, repo: group.repoName), undo: outcome.undo)
        } catch {
            guard current else { return }
            if case .conflict = error as? ShepherdError {
                autoFixError = L.t("epic_autofix_unavailable"); autoFixPick = nil
                await loadAutoFix()
            } else { autoFixError = L.t("epic_autofix_failed") + ": " + ShepherdErrorCopy.message(error) }
            return
        }
        try? await directory?.loadDetail(group, owner: owner)
    }
    /// Writes the applied fix's previous values back, verbatim as the server answered them.
    func undoFix() async {
        guard writable, !busy, let store, let applied = autoFixApplied else { return }
        busy = true; autoFixError = nil; autoFixSeq += 1
        defer { busy = false }
        do {
            let outcome = try await applyAutoFix(store.client, group.repoPath, group.parentNumber, .restore(applied.undo))
            guard current else { return }
            autoFix = outcome.blockers; autoFixApplied = nil; autoFixPick = nil
        } catch {
            if current { autoFixError = L.t("epic_autofix_undo_failed") + ": " + ShepherdErrorCopy.message(error) }
            return
        }
        try? await directory?.loadDetail(group, owner: owner)
    }
    /// A failed read keeps the known hold; a later read or `drain:status` corrects it.
    func loadHold() async {
        guard current, let store else { return }
        let drain: DrainStatus?
        do { drain = try await readDrain(store.client, group.repoPath) } catch { return }
        guard current else { return }
        hold = IOSEpicHold(drain, parent: group.parentNumber)
        halt = IOSEpicHalt(drain, repo: group.repoPath, parent: group.parentNumber)
        autoFixHold = drain.map { [$0.reason ?? "", $0.detail ?? ""].joined(separator: "|") }
        // The row's Fix needs the server's ways out before the detail ever opens.
        if halt != nil, autoFix == nil { await loadAutoFix() }
    }
    /// Releases the claim only while this epic still reports it (the web asks first, so does the
    /// caller), then rereads the hold and the graph. A refusal stays visible.
    func releaseClaim(_ number: Int) async {
        guard writable, !busy, let store, orphanedClaim == number else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            try await release(store.client, group.repoPath, number)
            guard current else { return }
            hold = nil
        } catch {
            guard current else { return }
            if case .conflict = error as? ShepherdError { self.error = L.t("drain_claims_changed") }
            else { self.error = L.t("drain_claims_failed") }
        }
        await loadHold()
        if current { try? await directory?.loadDetail(group, owner: owner) }
    }
    func update(_ patch: Components.Schemas.EpicRunPatch, requeueLeader: Bool? = nil) async {
        guard writable, !busy, let store else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            if patch.status == .running, requeueLeader == nil {
                // Starting supersedes silently on the server. Mirror web: never start blind.
                let other = try await readLeader(store.client, group.repoPath)
                guard current else { return }
                if let other,
                   other != group.parentNumber {
                    pendingStart = patch; leader = other; return
                }
            }
            let epic = try await write(store.client, group.repoPath, group.parentNumber, patch, requeueLeader ?? false)
            guard current else { return }
            directory?.accept(epic, group: group, owner: owner)
        } catch { if current { self.error = L.t("epic_update_failed") + ": " + ShepherdErrorCopy.message(error) }; return }
        // The epic's CLI may be what held it.
        await loadAutoFix()
    }
    func approve() async {
        guard let epic = digest?.epic, IOSEpicPolicy.actions(epic).contains(.approve) else { return }
        await approveNext()
    }
    /// The approve-next call itself; the server decides whether a spawn is waiting.
    private func approveNext() async {
        guard writable, !busy, let store else { return }
        busy = true; error = nil
        defer { busy = false }
        do {
            let epic = try await approveNext(store.client, group.repoPath, group.parentNumber)
            guard current else { return }
            directory?.accept(epic, group: group, owner: owner)
        } catch { if current { self.error = L.t("epic_approve_failed") + ": " + ShepherdErrorCopy.message(error) } }
    }
    func observe() async {
        guard current, let store else { return }
        await loadHold()
        // Events carry whole graphs; every presentation also reloads, so a dropped event heals.
        for await event in store.events() {
            guard !Task.isCancelled, current else { return }
            if case .unknown(let name, let payload) = event, name == "drain:status", let payload,
               let drain = try? JSONDecoder().decode(DrainStatus.self, from: payload), drain.repoPath == group.repoPath {
                hold = IOSEpicHold(drain, parent: group.parentNumber)
                halt = IOSEpicHalt(drain, repo: group.repoPath, parent: group.parentNumber)
                let autoFixKey = [drain.reason ?? "", drain.detail ?? ""].joined(separator: "|")
                if autoFixKey != autoFixHold {
                    // Never await inside the event loop: the tap buffers only the newest events.
                    // autoFixSeq keeps a late answer from overwriting a newer one.
                    autoFixHold = autoFixKey; Task { await self.loadAutoFix() }
                }
            }
            if case .unknown(let name, let payload) = event, name == "epic:update", let payload,
               let epic = try? JSONDecoder().decode(Epic.self, from: payload),
               epic.repoPath == group.repoPath, epic.parentIssueNumber == group.parentNumber {
                directory?.accept(epic, group: group, owner: owner)
            }
        }
    }
    /// Runs one of the hold's ways out — only while this epic's current hold still offers it (the
    /// server checks again), then rereads the hold. Opening a session is the caller's navigation.
    func resolve(_ action: IOSEpicHold.Action) async {
        guard let hold, hold.actions.contains(action) else { return }
        let parent = group.parentNumber
        switch action {
        case .openSession: return
        case .releaseClaim(let number): await releaseClaim(number)
        // The drain says it waits on this approval; the server re-checks (the web's EpicHoldLine).
        case .approve: await approveNext(); await loadHold()
        case .usageLift: await update(.init(ignoreUsageCeiling: true)); await loadHold()
        case .bootstrapOverride:
            await act({ try await self.overrideBootstrap($0, $1) }) { _ in L.t("automation_bootstrap_failed") }
        case .baseResolve:
            await act({ try await self.reworkBase($0, $1, parent) }, failed: IOSEpicHold.baseReworkFailed)
        case .baseContinue(let kind):
            await act({ try await self.overrideBase($0, $1, parent, kind) }) { _ in L.t("epic_base_action_failed") }
        }
    }
    private func act(_ call: (ShepherdClient, String) async throws -> Void, failed: (any Error) -> String) async {
        guard writable, !busy, let store else { return }
        busy = true; error = nil
        defer { busy = false }
        do { try await call(store.client, group.repoPath) }
        catch { if current { self.error = failed(error) } }
        await loadHold()
    }
    func confirm(requeue: Bool) {
        guard let patch = pendingStart else { return }
        cancelStart()
        Task { await update(patch, requeueLeader: requeue) }
    }
    func cancelStart() { leader = nil; pendingStart = nil }
    func perform(_ action: IOSEpicPolicy.Action) async {
        switch action {
        case .pause: await update(.init(status: .paused))
        case .resume: await update(.init(status: .running))
        case .approve: await approve()
        }
    }
}
