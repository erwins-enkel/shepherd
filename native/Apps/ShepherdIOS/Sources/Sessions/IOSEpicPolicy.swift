import Foundation
import ShepherdKit
import ShepherdAppCore

/// Where an epic child's session opens: its confirmed task ID (nil when unconfirmed) and the
/// machine it runs on, so the button and VoiceOver can name both.
struct IOSEpicJump {
    var task: String?
    var machine: String
    let open: () -> Void
}

/// iOS decisions live outside view bodies so the offered actions and wire patches agree.
enum IOSEpicPolicy {
    enum Action: Equatable { case pause, resume, approve }
    static func actions(_ epic: Epic) -> [Action] {
        switch epic.run.status.rawValue {
        case "running":
            return [.pause] + (epic.run.mode.iosValue == "attended" && epic.children.contains(where: \.isReady) ? [.approve] : [])
        case "paused": return [.resume]
        default: return []
        }
    }
    /// #4025 `epic_claim_orphaned`: the drain names this epic's blocked child by number in `detail`.
    static func orphanedClaim(_ drain: DrainStatus?, parent: Int) -> Int? {
        guard let drain, drain.reason == "epic_claim_orphaned", drain.epicParent == parent,
              let number = drain.detail.flatMap({ Int($0) }), number > 0 else { return nil }
        return number
    }
    static func canStart(_ child: EpicChild) -> Bool {
        child.sessionId == nil && child.elsewhere == nil && ["ready", "blocked"].contains(child.state.rawValue)
    }
    /// One entry of the epic's machine picker; `id` nil = Automatic.
    struct MachineOption: Identifiable, Equatable {
        let id: String?
        let label: String
    }
    /// Web `EpicRunSettings`: Automatic, this machine, every connected one, then a stored machine
    /// that is not connected right now, marked so. Empty (no picker) while no other machine is
    /// connected and none is stored. `available` is the placement preview's list, this one first.
    static func machineOptions(available: [SessionHost], stored: String?, known: [SessionHost]) -> [MachineOption] {
        guard available.count > 1 || stored != nil else { return [] }
        var options = [MachineOption(id: nil, label: L.t("newtask_runon_auto"))]
        for (index, host) in available.enumerated() {
            options.append(.init(id: host.instanceId,
                label: index == 0 ? L.t("epic_machine_here", host.name) : PlacementCopy.machineLabel(host)))
        }
        if let stored, !available.contains(where: { $0.instanceId == stored }) {
            let name = known.first { $0.instanceId == stored }?.name ?? String(stored.prefix(8))
            options.append(.init(id: stored, label: L.t("epic_machine_offline", name)))
        }
        return options
    }
    /// The session a child runs as: a child on another machine opens its mirrored session there
    /// (by its confirmed id, never by issue number), so nothing starts here.
    static func row(for child: EpicChild, group: IOSMergedSessionPresentation.EpicGroup?,
                    rows: [IOSMergedSessionPresentation.Row]) -> IOSMergedSessionPresentation.Row? {
        guard let elsewhere = child.elsewhere else { return group?.row(for: child) }
        guard let id = elsewhere.sessionId else { return nil }
        return rows.first { $0.session.id == id && ($0.session.host?.instanceId ?? elsewhere.host.instanceId) == elsewhere.host.instanceId }
    }
    /// The task ID a running / in-review child's open button names (the web's `childJumpSession`):
    /// only when the resolved row IS the session the epic record confirms (its own or the mirrored
    /// one) — never a row matched by issue number alone or a start the machine hasn't confirmed.
    static func jumpTask(_ child: EpicChild, row: IOSMergedSessionPresentation.Row) -> String? {
        guard child.isInFlight, let id = child.sessionId ?? child.elsewhere?.sessionId,
              row.session.id == id else { return nil }
        return row.session.desig
    }
    static func parentURL(_ epic: Epic) -> URL? {
        epic.children.lazy.compactMap { issueURL($0.url, kind: "issues", number: epic.parentIssueNumber) }.first
    }
    /// The repo named before a child's number (#4066): the forge slug, else the checkout name.
    static func repoLabel(slug: String?, name: String) -> String {
        guard let slug, !slug.isEmpty else { return name }
        return slug
    }
    /// An open PR of a child whose session ended (#4254).
    struct ArchivedReview: Identifiable, Equatable {
        let issue: Int
        let title: String
        let number: Int
        /// nil when the forge URL is not http(s): the row still shows, without a link.
        let url: URL?
        var id: Int { issue }
    }
    /// The web's `reviewsFor`: children with a server-confirmed open PR (`archivedReview`, never the
    /// unconfirmed `retiredPrNumber`) and no live session listed — its own in this repo, or the
    /// mirrored one its `elsewhere` names — so a child with a session row never shows twice.
    /// `sessions` / `mirrored` are every session the server lists, not the filtered view.
    static func archivedReviews(_ epic: Epic, sessions: [Session], mirrored: [Session]) -> [ArchivedReview] {
        let own = Set(sessions.filter { $0.status.known != .archived && $0.repoPath == epic.repoPath }
            .compactMap(\.issueNumber))
        let there = Set(mirrored.filter { $0.status.known != .archived }
            .compactMap { session in session.host.map { "\($0.instanceId)\u{1}\(session.id)" } })
        return epic.children.compactMap { child in
            guard let review = child.archivedReview, !child.isMerged, !own.contains(child.number) else { return nil }
            if let elsewhere = child.elsewhere, let id = elsewhere.sessionId,
               there.contains("\(elsewhere.host.instanceId)\u{1}\(id)") { return nil }
            let url = URL(string: review.url).flatMap { ["http", "https"].contains($0.scheme ?? "") && $0.host != nil ? $0 : nil }
            return ArchivedReview(issue: child.number, title: child.title, number: review.number, url: url)
        }
    }
    static func prURL(_ child: EpicChild) -> URL? {
        (child.prNumber ?? child.elsewhere?.prNumber).flatMap { issueURL(child.url, kind: "pull", number: $0) }
    }
    static func issueURL(_ raw: String, kind: String, number: Int) -> URL? {
        guard number > 0, var url = URLComponents(string: raw),
              ["https", "http"].contains(url.scheme ?? ""), url.host != nil else { return nil }
        var parts = url.path.split(separator: "/").map(String.init)
        guard parts.count >= 4, parts[parts.count - 2] == "issues", Int(parts.last ?? "") != nil else { return nil }
        parts[parts.count - 2] = kind; parts[parts.count - 1] = String(number)
        url.path = "/" + parts.joined(separator: "/"); url.query = nil; url.fragment = nil
        return url.url
    }
    static func issue(_ child: EpicChild) -> Issue {
        .init(number: child.number, title: child.title, body: child.body, url: child.url,
              labels: [], createdAt: 0, assignees: [], blockedBy: child.blockedBy)
    }
}

struct IOSEpicSettings {
    var mode: Components.Schemas.EpicRunPatch.ModePayload
    var provider: AgentProvider?
    var model: String
    var effort: String
    var ignoreUsageCeiling: Bool
    /// nil = Automatic, else the instance ID every child runs on.
    var machine: String?
    private let original: Components.Schemas.EpicRun
    init(_ run: Components.Schemas.EpicRun) {
        original = run
        mode = run.mode.iosValue == "attended" ? .attended : .auto
        provider = run.agentProvider
        model = run.model ?? "default"; effort = run.effort ?? "default"
        ignoreUsageCeiling = run.ignoreUsageCeiling ?? false
        machine = run.machine
    }
    func patch(start: Bool, running: Bool) -> Components.Schemas.EpicRunPatch {
        // Generated EpicRunPatch has single optionals and synthesized encodeIfPresent:
        // nil omits a key; it cannot send explicit JSON null to clear an override.
        // Until the generated contract supports nullable patches, omit inherit changes
        // rather than pinning server defaults. Existing overrides can be cleared on web.
        let ceiling = (start || running) && ignoreUsageCeiling
        var patch = Components.Schemas.EpicRunPatch(mode: mode.rawValue != original.mode.iosValue ? mode : nil,
              status: start ? .running : nil,
              agentProvider: provider != original.agentProvider ? provider : nil,
              model: provider != nil && model != (original.model ?? "default") && model != "default" ? model : nil,
              effort: provider != nil && effort != (original.effort ?? "default") && effort != "default" ? effort : nil,
              ignoreUsageCeiling: ceiling != (original.ignoreUsageCeiling ?? false) ? ceiling : nil)
        // Explicit JSON null makes it automatic again; omitted keeps the stored machine.
        if machine != original.machine { patch.machine = try? .init(unvalidatedValue: machine) }
        return patch
    }
    mutating func normalize(fableAvailable: Bool, mythosAvailable: Bool) {
        guard let provider else { model = "default"; effort = "default"; return }
        if model != "default", !ComposeRunConfig.providerModels(provider).contains(model)
            || !ComposeRunConfig.available(model, provider: provider, fableAvailable: fableAvailable,
                                           mythosAvailable: mythosAvailable) { model = "default" }
        if effort != "default", !ComposeRunConfig.providerEfforts(provider, model: model).contains(effort) { effort = "default" }
    }
}

extension Components.Schemas.EpicMode {
    var iosValue: String { value1?.rawValue ?? value2 ?? "" }
}
