import Foundation
import ShepherdAppCore
import ShepherdKit

/// Value-only snapshots: identities and all ordering/filtering are independent of SwiftUI.
enum IOSMergedSessionPresentation {
    struct Source {
        let profile: ServerProfile
        let groups: [HerdGroup]
        let sessions: [Session]
        let rendered: [Session]
        let git: [String: GitState]
        let finished: [Session]
        let owed: [PostMergeSteps]
        /// The server's own instance ID (`GET /api/instance`); `nil` until it answers.
        var instanceID: String? = nil
        /// Sessions this server mirrors from its connected machines (#2768).
        var remote: [Session] = []
        /// This server's repo index (`GET /api/repos`): a repo filter keeps mirrored sessions by
        /// the project slug of the repos it names (#3083).
        var repos: [Repo] = []
        /// This server's per-repo drain (`GET /api/drain`): its `epicParent` names the epic each
        /// repo's run leads, running or paused (#4072).
        var drain: [DrainStatus] = []
        /// The full epics this server leads, as loaded for its epic groups (`IOSEpicDirectory`):
        /// each child's `elsewhere` names the session on another machine the drain sent it to (#4285).
        var epics: [Epic] = []
        /// Reviews hidden by the Ready lens still affect the unfiltered top-bar tallies.
        var reviewing: Set<String> = []
        /// Epic graphs led by this server’s connected machines.
        var remoteEpics: [RemoteEpic] = []
    }
    struct Row: Identifiable {
        let profile: ServerProfile
        let session: Session
        /// Mirrored from a connected machine (#2768): read-only, labelled with that machine.
        var mirrored = false
        var stage: HerdStage = .active
        var status: IOSHerdStatus? = nil
        /// Integrated into its epic (#3016): merged work listed under the lifecycle groups, with its
        /// epic and — on another machine — how its settle there stands.
        var integrated: IntegratedChildNote? = nil
        var stageTagKey: StaticString? {
            if status == .merge { return "topbar_merge_label" }
            switch stage {
            case .waitingOnReviewer: return "herd_stage_name_waiting_reviewer"
            case .waitingOnMerger: return "herd_stage_name_waiting_merger"
            default: return nil
            }
        }
        var id: IOSSessionIdentity { .init(profileID: profile.id, sessionID: session.id) }
    }
    struct OwedRow: Identifiable {
        let profile: ServerProfile
        let record: PostMergeSteps
        var id: IOSSessionIdentity { .init(profileID: profile.id, sessionID: record.sessionId) }
    }
    /// One chip per repo NAME: the same repo checked out on several servers lives under
    /// different paths, and the operator still means one repo.
    struct Chip: Identifiable {
        let name: String
        let paths: Set<String>
        let count: Int
        var id: String { name }
    }
    struct Tallies {
        var active = 0; var idle = 0; var blocked = 0; var merge = 0; var total = 0
        subscript(_ status: IOSHerdStatus) -> Int {
            switch status {
            case .running: active
            case .idle: idle
            case .blocked: blocked
            case .merge: merge
            }
        }
    }
    struct RepoSection: Identifiable {
        let key: String
        let name: String
        var rows: [Row] = []
        var above = 0
        var counts: [IOSHerdStatus: Int] = [:]
        var id: String { key }
    }

    /// Epic members stay above the sections but contribute to their repo's heading counts.
    /// A checkout name is global across servers, just like the repo chips.
    static func repoSections(_ snapshot: Snapshot) -> [RepoSection] {
        let lifecycle = snapshot.groups.flatMap(\.rows)
        let above = snapshot.epicGroups.flatMap(\.rows)
        let localNames = Set((lifecycle + above).filter { !$0.mirrored }
            .map { ($0.session.repoPath as NSString).lastPathComponent })
        var sections: [String: RepoSection] = [:]
        func add(_ row: Row, above: Bool) {
            let name = (row.session.repoPath as NSString).lastPathComponent
            let key = row.mirrored && !localNames.contains(name) ? "remote:\(name)" : name
            var section = sections[key] ?? RepoSection(key: key, name: name)
            if above { section.above += 1 } else { section.rows.append(row) }
            if let status = row.status { section.counts[status, default: 0] += 1 }
            sections[key] = section
        }
        for row in lifecycle { add(row, above: false) }
        for row in above { add(row, above: true) }
        return sections.values.sorted {
            let order = $0.name.localizedStandardCompare($1.name)
            return order == .orderedSame ? $0.key < $1.key : order == .orderedAscending
        }
    }
    struct Group: Identifiable {
        let stage: HerdStage
        let rows: [Row]
        let heading: String?
        var id: HerdStage { stage }
    }
    /// One machine a connected server mirrors, as the server list shows it under that server.
    struct MirroredMachine: Identifiable, Equatable {
        let host: SessionHost
        let connection: SessionConnection
        /// The machine is itself a connected server, so its own connection shows its sessions
        /// and this server's copy is hidden (`Ownership`).
        let direct: Bool
        var id: String { host.instanceId }
    }
    struct EpicGroup: Identifiable {
        let id: String
        let profile: ServerProfile
        let repoPath: String
        let parentNumber: Int
        /// Each member’s lifecycle stage, used for cues and reloads.
        var stages: [String: HerdStage] = [:]
        var renderedStatuses: [String: SessionStatus] = [:]
        var prNumbers: [String: Int] = [:]
        var rows: [Row]
        /// Found through the repo's drain, with no child session listed here (#4072). It shows
        /// only once the loaded epic confirms a running or paused run (`IOSEpicDirectory`).
        var sessionless = false
        /// Read-only graph from the machine that leads this epic.
        var remote: RemoteEpic? = nil
        var repoName: String { (repoPath as NSString).lastPathComponent }
    }
    struct Snapshot {
        let epicGroups: [EpicGroup]
        let groups: [Group]
        let finished: [Row]
        let owed: [OwedRow]
        let chips: [Chip]
        let repos: Set<String>
        let tallies: Tallies
        /// What the origin chips count (#3999): the sessions the lens and repo filter list, before
        /// the origin filter.
        var originCounts = IOSSessionOrigin.Counts()
        /// Open settles of integrated children (#3016) whose session no connection lists — not
        /// mirrored yet, or gone there. The repo's drain reports them past the epic's record.
        var pendingSettles: [PendingSettle] = []
    }
    /// A mirrored machine's state line in the server list: "disconnected · …" in orange, or the
    /// quiet "Battery pause · since 14:32 · …" with its hint while the server reports the pause
    /// (#3810). Without that report (an older server) a lost link stays a plain disconnect.
    struct MirroredStatus: Equatable {
        let text: String
        let warns: Bool
        let hint: String?
    }
    static func mirroredStatus(_ machine: MirroredMachine, now: Int) -> MirroredStatus {
        let relation = L.t(machine.direct ? "native_ios_server_mirror_direct" : "native_ios_server_mirror_only")
        if let pause = RemoteSessionCopy.batteryPauseLabel(machine.connection, now: now) {
            return .init(text: "\(pause) · \(relation)", warns: false,
                hint: L.t("settings_machines_hint_battery_pause"))
        }
        return .init(text: "\(RemoteSessionCopy.stateLabel(machine.connection)) · \(relation)",
            warns: RemoteSessionCopy.isDisconnected(machine.connection), hint: nil)
    }
    static func serverHint(_ profile: ServerProfile, connectedCount: Int) -> String? {
        connectedCount > 1 ? profile.name : nil
    }
    /// Which connection shows each session (#2768). Sessions merge by `(instance ID, session ID)`:
    /// a server's own session is shown by the first connection that lists it, and a mirrored copy
    /// only while no connection lists that session as its own — so the owner's own connection is
    /// preferred. A server whose instance ID is not known yet keeps the per-server identity the
    /// list always had, and its own sessions still stand in for a mirrored copy with the same
    /// session ID (session IDs are UUIDs), so the moment before `/api/instance` answers shows no
    /// duplicate either.
    struct Ownership {
        private struct Key: Hashable { let instance: String; let session: String }
        private var owners: [Key: UUID] = [:]
        private var unkeyed: Set<String> = []

        init(_ sources: [Source]) {
            for source in sources {
                guard let instance = source.instanceID else {
                    unkeyed.formUnion(source.sessions.map(\.id))
                    continue
                }
                for session in source.sessions where owners[Key(instance: instance, session: session.id)] == nil {
                    owners[Key(instance: instance, session: session.id)] = source.profile.id
                }
            }
        }

        /// Whether `source` is the connection that shows `session`, one of its own.
        func shows(_ session: Session, from source: Source) -> Bool {
            guard let instance = source.instanceID else { return true }
            return owners[Key(instance: instance, session: session.id)] == source.profile.id
        }

        /// Whether a connection lists this mirrored session as its own.
        func ownedDirectly(_ session: Session) -> Bool {
            guard let host = session.host else { return false }
            return owners[Key(instance: host.instanceId, session: session.id)] != nil
                || unkeyed.contains(session.id)
        }
    }

    static func merge(_ sources: [Source], selectedRepos: Set<String>, lens: HerdLens = .all,
                      origin: IOSSessionOrigin? = nil, statusFilter: IOSHerdStatus? = nil,
                      now: Int = Int(Date().timeIntervalSince1970 * 1_000)) -> Snapshot {
        let ownership = Ownership(sources)
        let index = sources.flatMap(\.repos)
        // Sessions of connected machines that no connection lists as its own, each once however
        // many servers mirror it (#2768).
        var seenMirrored: Set<String> = []
        let live = sources.flatMap { source in
            source.remote.compactMap { session -> (source: Source, session: Session)? in
                guard let host = session.host, session.connection != nil, !ownership.ownedDirectly(session),
                      seenMirrored.insert("\(host.instanceId)\u{1}\(session.id)").inserted else { return nil }
                return (source, session)
            }
        }
        var counts: [String: Int] = [:]
        for source in sources {
            for session in source.sessions
            where session.status.known != .archived && ownership.shows(session, from: source) {
                counts[session.repoPath, default: 0] += 1
            }
        }
        // A mirrored session counts on the chip of a checkout of its project (by slug, as the
        // repo filter keeps it, #3704): one that runs sessions here first, else the first one
        // indexed, else a chip of the project itself. Without a slug it has no chip.
        let localPaths = Set(counts.keys)
        for (_, session) in live where session.status.known != .archived {
            guard let slug = session.remoteSlug?.lowercased(), !slug.isEmpty else { continue }
            let checkouts = Set(index.filter { $0.remoteSlug?.lowercased() == slug }.map(\.path)).sorted()
            let key = checkouts.first(where: localPaths.contains) ?? checkouts.first
                ?? MirroredRepoFilter.projectKey(slug)
            counts[key, default: 0] += 1
        }
        let repos = selectedRepos.intersection(counts.keys)
        func shown(_ path: String) -> Bool { repos.isEmpty || repos.contains(path) }
        let keptKeys = Set(MirroredRepoFilter.kept(live.map(\.session), selected: repos, repos: index)
            .map { "\($0.host!.instanceId)\u{1}\($0.id)" })
        let keptLive = live.filter { keptKeys.contains("\($0.session.host!.instanceId)\u{1}\($0.session.id)") }
        var tallies = Tallies()
        let rendered = Dictionary(sources.flatMap { source in
            source.rendered.map { (IOSSessionIdentity(profileID: source.profile.id, sessionID: $0.id), $0.status) }
        }, uniquingKeysWith: { first, _ in first })
        let stages = Dictionary(sources.flatMap { source in
            source.groups.flatMap { group in group.sessions.map {
                (IOSSessionIdentity(profileID: source.profile.id, sessionID: $0.id), group.stage)
            } }
        }, uniquingKeysWith: { first, _ in first })
        func stageOf(_ session: Session, source: Source) -> HerdStage {
            if let stage = stages[.init(profileID: source.profile.id, sessionID: session.id)] { return stage }
            // Panel lenses have no lifecycle rows. Classify their tallies from the same PR
            // snapshot, with the review signal the connected-machine classifier does not carry.
            var copy = session; copy.git = source.git[session.id]
            let stage = HerdClassifier.mirroredStage(copy, now: now)
            if source.reviewing.contains(session.id), stage != .merged, stage != .merging, stage != .ready {
                return .reviewerRunning
            }
            return stage
        }
        func statusOf(_ session: Session, source: Source, stage: HerdStage) -> IOSHerdStatus? {
            IOSHerdStatus.of(rendered: rendered[.init(profileID: source.profile.id, sessionID: session.id)]
                ?? session.status, stage: stage)
        }
        func tally(_ status: SessionStatus, stage: HerdStage) {
            guard status.known != .archived else { return }
            tallies.total += 1
            switch IOSHerdStatus.of(rendered: status, stage: stage) {
            case .running: tallies.active += 1
            case .blocked: tallies.blocked += 1
            case .idle: tallies.idle += 1
            case .merge: tallies.merge += 1
            case nil: break
            }
        }
        for source in sources {
            let rawSessions = Dictionary(source.sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            for session in source.rendered where shown(session.repoPath) && ownership.shows(session, from: source) {
                // Stage decisions use raw status; only the global status uses the rendered copy.
                let raw = rawSessions[session.id] ?? session
                tally(session.status, stage: stageOf(raw, source: source))
            }
        }
        for (_, session) in keptLive { tally(session.status, stage: HerdClassifier.mirroredStage(session, now: now)) }
        // Sessions of connected machines join the lifecycle groups in the All lens (#3055), placed
        // by the PR state their machine reports. The repo filter's chips name checkouts of the
        // connected servers, so it keeps the mirrored sessions of the same project by slug (#3083).
        // The origin filter (#3999) narrows every list it applies to after counting it, so the
        // lifecycle groups, epic groups and Done keep their shape.
        var originCounts = IOSSessionOrigin.Counts()
        func kept(_ session: Session) -> Bool { origin == nil || IOSSessionOrigin(session) == origin }
        var mirrored: [HerdStage: [Row]] = [:]
        for (source, session) in keptLive where lens == .all {
            originCounts.add(session)
            let stage = HerdClassifier.mirroredStage(session, now: now)
            let status = IOSHerdStatus.of(rendered: session.status, stage: stage)
            guard kept(session), statusFilter == nil || status == statusFilter else { continue }
            mirrored[stage, default: []]
                .append(Row(profile: source.profile, session: session, mirrored: true, stage: stage, status: status))
        }
        // A connected server shows its own epics directly. Other machines' graphs are kept
        // once across coordinators and scoped by project slug, never by their checkout paths.
        let connectedInstances = Set(sources.compactMap(\.instanceID))
        let slugs = Set(index.compactMap { repo -> String? in
            guard let slug = repo.remoteSlug, !slug.isEmpty,
                  repos.contains(repo.path) || repos.contains(repo.realPath) else { return nil }
            return slug.lowercased()
        }).union(repos.compactMap(MirroredRepoFilter.projectSlug))
        func remoteKey(_ remote: RemoteEpic) -> String {
            "remote:\(remote.host.instanceId):\(remote.epic.repoPath)#\(remote.epic.parentIssueNumber)"
        }
        var seenEpics: Set<String> = []
        let remoteEpics = sources.flatMap { source in
            source.remoteEpics.compactMap { remote -> (source: Source, remote: RemoteEpic)? in
                guard !connectedInstances.contains(remote.host.instanceId),
                      repos.isEmpty || remote.remoteSlug.map({ slugs.contains($0.lowercased()) }) == true,
                      seenEpics.insert(remoteKey(remote)).inserted else { return nil }
                return (source, remote)
            }
        }
        // A child the drain sent to another machine joins its epic's group on the server that leads
        // the epic once that machine confirms the start (#4285, the web's `sentIndex`): keyed by the
        // machine's instance ID and the session there, so a same-named session on another machine
        // never matches. Only an epic its repo's drain still leads (the web's `activeEpicKeys`).
        struct Sent {
            let profile: ServerProfile; let repoPath: String; let parent: Int; let child: EpicChild
            var remote: RemoteEpic? = nil
        }
        var sent: [String: Sent] = [:]
        for source in sources {
            for epic in source.epics where shown(epic.repoPath) && source.drain.contains(where: {
                $0.repoPath == epic.repoPath && $0.epicParent == epic.parentIssueNumber
            }) {
                for child in epic.children {
                    guard let there = child.elsewhere, let id = there.sessionId else { continue }
                    let key = "\(there.host.instanceId)\u{1}\(id)"
                    if sent[key] == nil {
                        sent[key] = Sent(profile: source.profile, repoPath: epic.repoPath, parent: epic.parentIssueNumber,
                            child: child)
                    }
                }
            }
        }
        // A child a connected machine's epic sent on to yet another machine joins that remote
        // epic's group the same way (the web builds `sentIndex` over remote epics too).
        for (source, remote) in remoteEpics {
            for child in remote.epic.children {
                guard let there = child.elsewhere, let id = there.sessionId else { continue }
                let key = "\(there.host.instanceId)\u{1}\(id)"
                if sent[key] == nil {
                    sent[key] = Sent(profile: source.profile, repoPath: remote.epic.repoPath,
                        parent: remote.epic.parentIssueNumber, child: child, remote: remote)
                }
            }
        }
        /// The sent child a session on `instance` is, never an archived or shelved one (the web's
        /// `sentEpicOf`).
        func sentEpic(_ session: Session, on instance: String?) -> Sent? {
            guard let instance, session.status.known != .archived,
                  session.additionalProperties.value["shelved"] as? Bool != true else { return nil }
            return sent["\(instance)\u{1}\(session.id)"]
        }
        // A session whose own PR its loaded epic integrated for its child is merged work, not active
        // epic work (#3016, the web's `isIntegratedMember`): it stays in the lifecycle groups with
        // a note instead of joining its epic. An older server never sends `integratedPrNumber`.
        var children: [String: EpicChild] = [:]
        for source in sources {
            for epic in source.epics {
                for child in epic.children {
                    children["\(source.profile.id)\u{1}\(epic.repoPath)#\(epic.parentIssueNumber)#\(child.number)"] = child
                }
            }
        }
        var integrated: [IOSSessionIdentity: IntegratedChildNote] = [:]
        func integratedLocally(_ row: Row, parent: Int, git: GitState?) -> Bool {
            guard let issue = row.session.issueNumber,
                  IntegratedChildNote.isIntegrated(children["\(row.profile.id)\u{1}\(row.session.repoPath)#\(parent)#\(issue)"],
                      git: git) else { return false }
            integrated[row.id] = .init(parentIssueNumber: parent, host: row.session.host, settle: nil)
            return true
        }
        func integratedThere(_ row: Row, _ target: Sent, git: GitState?) -> Bool {
            guard IntegratedChildNote.isIntegrated(target.child, git: git) else { return false }
            let open = target.child.remoteSettle.flatMap { $0.sessionId == row.session.id ? $0 : nil }
            integrated[row.id] = .init(parentIssueNumber: target.parent,
                host: open?.host ?? target.child.elsewhere?.host ?? row.session.host, settle: open?.reason)
            return true
        }
        var remoteChildren: [String: (remote: RemoteEpic, child: EpicChild)] = [:]
        for entry in remoteEpics {
            for child in entry.remote.epic.children where child.number != entry.remote.epic.parentIssueNumber {
                let key = "\(entry.remote.host.instanceId)\u{1}\(entry.remote.epic.repoPath)#\(child.number)"
                if remoteChildren[key] == nil { remoteChildren[key] = (entry.remote, child) }
            }
        }
        var epics: [String: EpicGroup] = [:]
        func join(_ row: Row, profile: ServerProfile, repoPath: String, parent: Int, stage: HerdStage,
                  status: SessionStatus?, pr: Int?, remote: RemoteEpic? = nil) {
            let key = remote.map(remoteKey) ?? "\(profile.id):\(repoPath)#\(parent)"
            if epics[key] == nil {
                epics[key] = EpicGroup(id: key, profile: profile, repoPath: repoPath, parentNumber: parent, rows: [], remote: remote)
            }
            epics[key]?.rows.append(row)
            epics[key]?.stages[row.session.id] = stage
            epics[key]?.renderedStatuses[row.session.id] = status
            epics[key]?.prNumbers[row.session.id] = pr
        }
        // The repos' drains list the open settles of integrated children on other machines, keyed by
        // machine and session (#3016); a listed row's note takes what its epic grouping lacks.
        let settles = PendingSettle.all(sources.flatMap(\.drain))
        let openSettle = Dictionary(settles.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        func noted(_ row: Row) -> Row {
            var row = row
            let instance = row.mirrored ? row.session.host?.instanceId
                : sources.first { $0.profile.id == row.profile.id }?.instanceID
            row.integrated = PendingSettle.note(integrated[row.id],
                open: instance.flatMap { openSettle[PendingSettle.key(instance: $0, session: row.session.id)] })
            return row
        }
        let groups = HerdStage.allCases.compactMap { stage -> Group? in
            var rows = sources.flatMap { source in
                source.groups.filter { $0.stage == stage }.flatMap(\.sessions)
                    .filter { shown($0.repoPath) && ownership.shows($0, from: source) }
                    .map { Row(profile: source.profile, session: $0, stage: stage,
                        status: statusOf($0, source: source, stage: stage)) }
            }
            if lens == .all || lens == .ready {
                for row in rows { originCounts.add(row.session) }
            }
            rows = rows.filter { kept($0.session) && (statusFilter == nil || $0.status == statusFilter) }
            guard !rows.isEmpty || mirrored[stage] != nil else { return nil }
            // Core preserves the server's ORDER BY createdAt. Across servers use that same
            // key, with a stable tie; a single server keeps its exact existing ordering.
            if sources.count > 1 {
                rows = rows.enumerated().sorted {
                    $0.element.session.createdAt == $1.element.session.createdAt ? $0.offset < $1.offset
                        : $0.element.session.createdAt < $1.element.session.createdAt
                }.map(\.element)
            }
            rows = rows.filter { row in
                let source = sources.first { $0.profile.id == row.profile.id }
                let status = source?.rendered.first { $0.id == row.session.id }?.status
                let pr = source?.git[row.session.id]?.number
                // A connected machine's own session the drain of another connected server sent.
                if let target = sentEpic(row.session, on: source?.instanceID) {
                    if integratedThere(row, target, git: source?.git[row.session.id]) { return true }
                    join(row, profile: target.profile, repoPath: target.repoPath, parent: target.parent,
                        stage: stage, status: status, pr: pr, remote: target.remote)
                    return false
                }
                guard let parent = row.session.epicParent,
                    row.session.issueNumber != parent else { return true }
                if integratedLocally(row, parent: parent, git: source?.git[row.session.id]) { return true }
                join(row, profile: row.profile, repoPath: row.session.repoPath, parent: parent,
                    stage: stage, status: status, pr: pr)
                return false
            }
            // Sent children take priority, then children of a remote epic. Other mirrored rows
            // interleave by start time, keeping local order (web `joinMirrored`).
            if let remote = mirrored[stage]?.filter({ row in
                let session = row.session
                if let target = sentEpic(session, on: session.host?.instanceId) {
                    if integratedThere(row, target, git: session.git) { return true }
                    join(row, profile: target.profile, repoPath: target.repoPath, parent: target.parent,
                        stage: stage, status: session.status, pr: session.git?.number, remote: target.remote)
                    return false
                }
                guard session.status.known != .archived,
                      session.additionalProperties.value["shelved"] as? Bool != true,
                      let host = session.host, let issue = session.issueNumber,
                      let target = remoteChildren["\(host.instanceId)\u{1}\(session.repoPath)#\(issue)"] else { return true }
                if IntegratedChildNote.isIntegrated(target.child, git: session.git) {
                    integrated[row.id] = .init(parentIssueNumber: target.remote.epic.parentIssueNumber, host: host, settle: nil)
                    return true
                }
                join(row, profile: row.profile, repoPath: target.remote.epic.repoPath,
                    parent: target.remote.epic.parentIssueNumber, stage: stage, status: session.status,
                    pr: session.git?.number, remote: target.remote)
                return false
            }), !remote.isEmpty {
                var joined: [Row] = []
                var next = 0
                let byStart = remote.enumerated().sorted {
                    $0.element.session.createdAt == $1.element.session.createdAt ? $0.offset < $1.offset
                        : $0.element.session.createdAt < $1.element.session.createdAt
                }.map(\.element)
                for row in rows {
                    while next < byStart.count, byStart[next].session.createdAt < row.session.createdAt {
                        joined.append(byStart[next]); next += 1
                    }
                    joined.append(row)
                }
                rows = joined + byStart[next...]
            }
            guard !rows.isEmpty else { return nil }
            rows = rows.map(noted)
            let names = rows.map { row in
                row.mirrored ? row.session.git?.handoffWho
                    : sources.first { $0.profile.id == row.profile.id }?.git[row.session.id]?.handoffWho
            }.map { $0?.isEmpty == false ? $0 : nil }
            let who = Set(names).count == 1 ? names.first.flatMap { $0 } : nil
            let count = String(rows.count)
            let heading: String?
            if names.allSatisfy({ $0 == nil }), stage == .waitingOnReviewer {
                heading = L.t("herd_waiting_reviewer_group_maintainers", count)
            } else if names.allSatisfy({ $0 == nil }), stage == .waitingOnMerger {
                heading = L.t("herd_waiting_merger_group_maintainers", count)
            } else if let key = stage.headingKey(who: who) {
                heading = who.map { L.t(key, $0, count) } ?? L.t(key, count)
            } else { heading = nil }
            return Group(stage: stage, rows: rows, heading: heading)
        }
        let scopedFinished = sources.flatMap { source in
            source.finished.filter { shown($0.repoPath) }.map { Row(profile: source.profile, session: $0) }
        }
        if lens == .done { for row in scopedFinished { originCounts.add(row.session) } }
        let finished = scopedFinished.filter { kept($0.session) }.enumerated().sorted {
            let a = $0.element.session, b = $1.element.session
            let left = a.archivedAt ?? a.updatedAt, right = b.archivedAt ?? b.updatedAt
            return left == right ? (a.id == b.id ? $0.offset < $1.offset : a.id < b.id) : left > right
        }.map(\.element)
        let owed = sources.flatMap { source in
            MergeRules.owed(source.owed, repos: repos).map { OwedRow(profile: source.profile, record: $0) }
        }.enumerated().sorted {
            let left = $0.element.record.createdAt, right = $1.element.record.createdAt
            return left == right ? $0.offset < $1.offset : left > right
        }.map(\.element)
        func byRepoThenParent(_ a: EpicGroup, _ b: EpicGroup) -> Bool {
            let byRepo = a.repoName.localizedStandardCompare(b.repoName)
            if byRepo != .orderedSame { return byRepo == .orderedAscending }
            if a.parentNumber != b.parentNumber { return a.parentNumber < b.parentNumber }
            return a.id < b.id
        }
        // A repo's drain names the epic its run leads (#4072, the web's `sessionlessEpicGroups`).
        // Without a child session listed on that server it still gets a group, in the All lens
        // without an origin filter, after the groups with sessions. Any listed member, also one
        // outside the lifecycle groups, keeps the epic from showing twice.
        var sessionless: [EpicGroup] = []
        if lens == .all, origin == nil, statusFilter == nil {
            for source in sources {
                for drain in source.drain {
                    guard let parent = drain.epicParent, shown(drain.repoPath) else { continue }
                    let key = "\(source.profile.id):\(drain.repoPath)#\(parent)"
                    guard epics[key] == nil, !sessionless.contains(where: { $0.id == key }),
                          !source.sessions.contains(where: {
                              $0.status.known != .archived && $0.repoPath == drain.repoPath
                                  && $0.epicParent == parent && $0.issueNumber != parent
                                  && integrated[.init(profileID: source.profile.id, sessionID: $0.id)] == nil
                          }) else { continue }
                    sessionless.append(EpicGroup(id: key, profile: source.profile, repoPath: drain.repoPath,
                        parentNumber: parent, rows: [], sessionless: true))
                }
            }
        }
        if lens == .all, origin == nil, statusFilter == nil {
            let listed = keptLive.map(\.session).filter { $0.status.known != .archived }
            let listedIDs = Set(listed.compactMap { session in
                session.host.map { "\($0.instanceId)\u{1}\(session.id)" }
            }).union(sources.flatMap { source -> [String] in
                guard let instance = source.instanceID else { return [] }
                // Ownership removes a directly connected worker's mirrored copy. Its own
                // listed session still proves a dispatched child has an agent elsewhere.
                return source.sessions.filter {
                    $0.status.known != .archived && shown($0.repoPath) && ownership.shows($0, from: source)
                }.map { "\(instance)\u{1}\($0.id)" }
            })
            let listedIssues = Set(listed.compactMap { session -> String? in
                guard let host = session.host, let issue = session.issueNumber else { return nil }
                return "\(host.instanceId)\u{1}\(session.repoPath)#\(issue)"
            })
            for (source, remote) in remoteEpics {
                let epic = remote.epic, key = remoteKey(remote)
                guard epics[key] == nil,
                      ["running", "paused"].contains(epic.run.status.rawValue),
                      epic.children.isEmpty || !epic.children.allSatisfy({ $0.state.rawValue == "merged" }),
                      !epic.children.contains(where: { child in
                          if listedIssues.contains("\(remote.host.instanceId)\u{1}\(epic.repoPath)#\(child.number)") {
                              return true
                          }
                          guard let there = child.elsewhere, let id = there.sessionId else { return false }
                          return listedIDs.contains("\(there.host.instanceId)\u{1}\(id)")
                      }) else { continue }
                sessionless.append(EpicGroup(id: key, profile: source.profile, repoPath: epic.repoPath,
                    parentNumber: epic.parentIssueNumber, rows: [], sessionless: true, remote: remote))
            }
        }
        let epicGroups = epics.values.sorted(by: byRepoThenParent) + sessionless.sorted(by: byRepoThenParent)
        // An open settle no connection lists gets its own quiet row under the lifecycle groups, in
        // the plain All lens like the session-less epic groups (the web's `unlistedSettles`).
        var listed: Set<String> = []
        for source in sources {
            for session in source.remote {
                if let host = session.host { listed.insert(PendingSettle.key(instance: host.instanceId, session: session.id)) }
            }
            if let instance = source.instanceID {
                for session in source.sessions { listed.insert(PendingSettle.key(instance: instance, session: session.id)) }
            }
        }
        let pending = lens == .all && origin == nil && statusFilter == nil
            ? settles.filter { !listed.contains($0.id) && shown($0.repoPath) } : []
        return Snapshot(epicGroups: epicGroups, groups: groups, finished: finished, owed: owed,
            chips: chips(counts), repos: repos, tallies: tallies, originCounts: originCounts, pendingSettles: pending)
    }

    /// One chip per checkout name; a project only other machines run is named by its repo, or by
    /// its `owner/repo` where a chip of that name exists, so another project of the same name
    /// never joins it.
    private static func chips(_ counts: [String: Int]) -> [Chip] {
        let paths = counts.keys.filter { MirroredRepoFilter.projectSlug($0) == nil }
        var chips = Dictionary(grouping: paths) { ($0 as NSString).lastPathComponent }
            .map { Chip(name: $0.key, paths: Set($0.value), count: $0.value.reduce(0) { $0 + counts[$1]! }) }
        let projects = counts.keys.compactMap { key in MirroredRepoFilter.projectSlug(key).map { (key, $0) } }
        let short = { (slug: String) in (slug as NSString).lastPathComponent }
        for (key, slug) in projects {
            let name = short(slug)
            let collides = chips.contains { $0.name.lowercased() == name }
                || projects.contains { $0.1 != slug && short($0.1) == name }
            chips.append(Chip(name: collides ? slug : name, paths: [key], count: counts[key]!))
        }
        return chips.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    /// The machines each connected server mirrors, keyed by that server's profile, in the order
    /// its mirrored sessions list them. Only machines with at least one mirrored session show up:
    /// the data is the `host` of those sessions.
    static func mirroredMachines(_ sources: [Source]) -> [UUID: [MirroredMachine]] {
        let ownership = Ownership(sources)
        let instances = Set(sources.compactMap(\.instanceID))
        var result: [UUID: [MirroredMachine]] = [:]
        for source in sources {
            var order: [String] = []
            var byMachine: [String: [Session]] = [:]
            for session in source.remote {
                guard let host = session.host, session.connection != nil,
                      host.instanceId != source.instanceID else { continue }
                if byMachine[host.instanceId] == nil { order.append(host.instanceId) }
                byMachine[host.instanceId, default: []].append(session)
            }
            let machines = order.compactMap { id -> MirroredMachine? in
                guard let sessions = byMachine[id], let host = sessions[0].host,
                      let connection = sessions[0].connection else { return nil }
                return MirroredMachine(host: host, connection: connection,
                    direct: instances.contains(id) || sessions.allSatisfy(ownership.ownedDirectly))
            }
            if !machines.isEmpty { result[source.profile.id] = machines }
        }
        return result
    }

    /// `epics`: each server's loaded epics by profile ID (`IOSEpicDirectory.epics`), which place
    /// the children it sent to other machines in its epic groups (#4285).
    @MainActor static func snapshot(_ hub: IOSServerHub, epics: [UUID: [Epic]] = [:]) -> Snapshot {
        merge(sources(hub, epics: epics), selectedRepos: hub.selectedRepos, lens: hub.lens, origin: hub.originFilter,
            statusFilter: hub.statusFilter)
    }

    @MainActor static func sources(_ hub: IOSServerHub, epics: [UUID: [Epic]] = [:]) -> [Source] {
        hub.connected.compactMap { app -> Source? in
            guard let profile = app.activeProfile, let sidebar = app.extension(SidebarModel.self) else { return nil }
            let sessions = app.store?.sessions ?? []
            return Source(profile: profile, groups: sidebar.groups, sessions: sessions,
                rendered: sessions.map(sidebar.rendered), git: app.extension(HerdSignals.self)?.git ?? [:],
                finished: app.extension(QueuesModel.self)?.finishedSessions ?? [],
                owed: app.extension(MergeModel.self)?.snapshot.owed ?? [],
                instanceID: app.extension(IOSInstanceIdentity.self)?.instanceID,
                remote: app.store?.remoteSessions ?? [], repos: app.store?.repos ?? [],
                drain: app.extension(MergeModel.self)?.snapshot.drain ?? [], epics: epics[profile.id] ?? [],
                reviewing: Set(sessions.filter {
                    app.extension(HerdSignals.self)?.isReviewing($0.id) == true
                        || app.extension(PlanModel.self)?.reviewing.contains($0.id) == true
                }.map(\.id)),
                remoteEpics: app.extension(IOSRemoteEpics.self)?.epics ?? [])
        }
    }
}
