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
    var busy = false
    /// #4025: the child whose drain claim holds this running epic although no session or PR owns
    /// it — the run reads as paused until the claim goes.
    var orphanedClaim: Int?
    var error: String?
    var leader: Int?
    /// The machines the epic's children can be pinned to, this one first; empty while none other
    /// is connected (the placement preview is inactive then) or before it answered.
    var machines: [SessionHost] = []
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
         }) {
        self.group = group; self.owner = owner; self.directory = directory
        activation = owner.activationGeneration; store = owner.store
        self.readLeader = readLeader; self.write = write; self.approveNext = approveNext
        self.readMachines = readMachines; self.readDrain = readDrain; self.release = release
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
    }
    /// A failed read keeps the known hold; a later read or `drain:status` corrects it.
    func loadHold() async {
        guard current, let store else { return }
        let drain: DrainStatus?
        do { drain = try await readDrain(store.client, group.repoPath) } catch { return }
        if current { orphanedClaim = IOSEpicPolicy.orphanedClaim(drain, parent: group.parentNumber) }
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
            orphanedClaim = nil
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
        } catch { if current { self.error = L.t("epic_update_failed") + ": " + ShepherdErrorCopy.message(error) } }
    }
    func approve() async {
        guard writable, !busy, let store, let epic = digest?.epic,
              IOSEpicPolicy.actions(epic).contains(.approve) else { return }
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
                orphanedClaim = IOSEpicPolicy.orphanedClaim(drain, parent: group.parentNumber)
            }
            if case .unknown(let name, let payload) = event, name == "epic:update", let payload,
               let epic = try? JSONDecoder().decode(Epic.self, from: payload),
               epic.repoPath == group.repoPath, epic.parentIssueNumber == group.parentNumber {
                directory?.accept(epic, group: group, owner: owner)
            }
        }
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
