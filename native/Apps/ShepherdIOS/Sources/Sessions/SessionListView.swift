import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct SessionListView: View {
    let model: SidebarModel
    let select: (String) -> Void
    @Environment(AppModel.self) private var app
    @Environment(IOSServerHub.self) private var hub: IOSServerHub?
    @State private var epicDirectory = IOSEpicDirectory()
    @State private var collapsedEpics: Set<String> = []
    @State private var expandedFolds: Set<String> = []
    @State private var epicSheet: IOSEpicSelection?
    @State private var refreshError: String?
    @State private var showingRepos = false
    @State private var showingRepoSettings = false
    @State private var repoSettings: IOSRepoSettingsControl?
    @State private var commandPins: IOSCommandBarPins?
    @State private var showingCommandBar = false
    @State private var commandAction: IOSCommandBarPresentation.Action?
    @State private var commandPull = IOSCommandBarPull()
    @State private var commandRefreshing = false
    @State private var explainingStage: HerdStage?
    @State private var explanationTitle = ""
    @State private var clearingMerged: [IOSMergedSessionPresentation.Row] = []
    @State private var clearMergedBusy = false
    @State private var clearMergedCaution = IOSClearMergedCaution()
    /// nil follows the band's default: open while an epic waits on the operator.
    @State private var epicsBandCollapsed: Bool?
    /// Cards the operator opened or closed; the rest follow the default (first waiting one open).
    @State private var expandedEpicCards: [String: Bool] = [:]
    @State private var expandedEpicChildren: Set<String> = []
    @State private var pendingLand: PendingLand?
    @State private var showingEpicsHelp = false
    /// The origin filter without a hub (single-server fixtures); the hub owns it otherwise.
    @State private var localOrigin: IOSSessionOrigin?
    @State private var localStatus: IOSHerdStatus?
    @AppStorage(IOSHerdLayout.defaultsKey) private var localLayout: IOSHerdLayout = .stage
    @AppStorage(IOSHerdLayout.collapsedKey) private var localCollapsedRepos: Data = Data()
    @State private var doneViewEpics = false
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    private var layout: IOSSessionListLayout { .init(sizeClass: sizeClass) }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 20)) { context in
            content(now: Int(context.date.timeIntervalSince1970 * 1_000))
        }
        .task(id: upNextModels.map(ObjectIdentifier.init)) {
            let models = upNextModels
            await withTaskGroup(of: Void.self) { group in
                for queues in models {
                    group.addTask { await queues.observeUpNext() }
                }
                await group.waitForAll()
            }
        }
        .task(id: doneModels.map(ObjectIdentifier.init)) {
            let models = doneModels
            await withTaskGroup(of: Void.self) { group in
                for queues in models { group.addTask { await queues.observeDone() } }
                await group.waitForAll()
            }
        }
        .task(id: recapModels.map(ObjectIdentifier.init)) {
            let models = recapModels
            await withTaskGroup(of: Void.self) { group in
                for actions in models { group.addTask { await actions.observeRecaps() } }
                await group.waitForAll()
            }
        }
        .background(SessionListStyle.background)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if layout.bottomBar { bottomBar }
        }
        .sheet(item: $epicSheet) { selection in
            if let group = selection.resolve(in: presentation.epicGroups) ?? selection.fallback {
                let owner = hub?.models[group.profile.id] ?? app
                TimelineView(.periodic(from: .now, by: 20)) { context in
                    IOSEpicSheet(control: epicDirectory.control(group, owner: owner),
                        now: Int(context.date.timeIntervalSince1970 * 1_000), session: { child in
                            let row = {
                                IOSEpicPolicy.row(for: child, group: selection.resolve(in: presentation.epicGroups),
                                    rows: presentation.groups.flatMap(\.rows))
                            }
                            guard let found = row() else { return nil }
                            return IOSEpicJump(task: IOSEpicPolicy.jumpTask(child, row: found),
                                machine: found.session.host?.name ?? found.profile.name) {
                                guard let row = row() else { return }
                                epicSheet = nil; selectRow(row.id)
                            }
                        }, created: { id in
                            epicSheet = nil
                            selectRow(.init(profileID: group.profile.id, sessionID: id))
                        })
                }
            }
        }
        .sheet(isPresented: $showingCommandBar, onDismiss: {
            if let action = commandAction { commandAction = nil; runCommandBar(action) }
        }) {
            if let commandPins {
                IOSCommandBarSheet(snapshot: presentation, facts: commandFacts, pins: commandPins, pinSources: commandPinSources,
                    availability: .init(newTask: app.liveRequestAudit == nil && (hub.map { $0.composeModel != nil } ?? (app.store != nil)),
                        selected: hub?.selection ?? app.activeProfile.flatMap { profile in app.selectedSessionID.map { .init(profileID: profile.id, sessionID: $0) } }),
                    app: hub?.focused ?? app) { commandAction = $0; showingCommandBar = false }
            }
        }
        .background {
            Button(L.t("commandbar_title")) { openCommandBar() }
                .keyboardShortcut("k", modifiers: .command).frame(width: 0, height: 0).clipped().accessibilityHidden(true)
        }
        .sheet(isPresented: $showingRepoSettings) { IOSRepoSettingsDirectory(owners: hub?.connected ?? [app]) }
        .sheet(item: $repoSettings) { IOSRepoSettingsSheet(control: $0) }
        .sheet(isPresented: $showingRepos) { IOSServerReposSheet(model: model) }
        .sheet(isPresented: $showingEpicsHelp) { IOSCompletedEpicsHelpSheet() }
        .sheet(isPresented: Binding(get: { explainingStage != nil }, set: { if !$0 { explainingStage = nil } })) {
            if let stage = explainingStage, let explanation = IOSSessionListPresentation.groupHelp(stage) {
                NavigationStack {
                    ScrollView {
                        Text(verbatim: explanation).sessionFont().foregroundStyle(SessionListStyle.ink)
                            .frame(maxWidth: .infinity, alignment: .leading).padding()
                    }
                    .background(SessionListStyle.background)
                    .navigationTitle(explanationTitle)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar { ToolbarItem(placement: .confirmationAction) {
                        Button(L.t("common_close")) { explainingStage = nil }
                    } }
                }
                .presentationDetents([.medium, .large])
                .preferredColorScheme(.dark)
            }
        }
        .confirmationDialog(L.t("clearmerged_title"),
            isPresented: Binding(get: { !clearingMerged.isEmpty }, set: { if !$0 { clearingMerged = [] } }),
            titleVisibility: .visible, presenting: clearingMerged) { rows in
            Button(L.t("clearmerged_confirm", String(rows.count)), role: .destructive) { Task { await clearMerged(rows) } }
            Button(L.t("common_cancel"), role: .cancel) {}
        } message: { rows in
            Text(verbatim: IOSClearMergedCaution.message(count: rows.count, caution: clearMergedCaution))
        }
        .navigationTitle("")
        .toolbar(.hidden, for: .navigationBar)
        .navigationBarTitleDisplayMode(.inline)
        .toolbarBackground(SessionListStyle.background, for: .navigationBar)
        .toolbarBackground(.visible, for: .navigationBar)
        .toolbarColorScheme(.dark, for: .navigationBar)
        .tint(SessionListStyle.amber)
        .preferredColorScheme(.dark)
        .accessibilityIdentifier("session-list")
        .task(id: epicLoadIdentity) {
            await epicDirectory.load(presentation.epicGroups, owners: hub?.models ?? [:], fallback: app)
        }
        .onChange(of: selectionIDs) { _, _ in
            for owner in hub?.connected ?? [app] {
                owner.reconcileSelection(against: Self.listedSessions(of: owner).map(\.id))
            }
        }
    }

    private var commandSheetOpen: Bool {
        showingCommandBar || showingRepos || showingRepoSettings || repoSettings != nil || showingEpicsHelp || epicSheet != nil || explainingStage != nil
            || pendingLand != nil || !clearingMerged.isEmpty || app.sheet != nil
            || hub?.routedSheet != nil || hub?.managingServers == true
    }
    private func openCommandBar() {
        guard !commandSheetOpen else { return }
        if commandPins == nil { commandPins = IOSCommandBarPins(defaults: app.composerDefaults) }
        commandPull = IOSCommandBarPull(); showingCommandBar = true
    }
    private func refreshFromCommandBar() {
        guard !commandSheetOpen, !commandRefreshing else { return }
        commandRefreshing = true
        Task { await refresh(); commandRefreshing = false }
    }
    private var commandFacts: [IOSSessionIdentity: IOSCommandBarPresentation.SessionFacts] {
        IOSCommandBarContext.facts(presentation, owners: hub?.models ?? [:], fallback: app, sidebar: model)
    }
    private var commandPinSources: IOSCommandBarPinSources {
        var sources = IOSCommandBarPinSources()
        for owner in hub?.connected ?? [app] {
            guard let profile = owner.activeProfile, let store = owner.store,
                  store.hasLoadedSessions, store.lastError == nil,
                  store.connection == .live || store.connection == .firstRunPending else { continue }
            sources.sessionIDs[profile.id] = Set((store.sessions + store.remoteSessions).map(\.id))
        }
        return sources
    }
    private func runCommandBar(_ action: IOSCommandBarPresentation.Action) {
        switch action {
        case .session(let id), .command(.nextNeedsYou(let id)): selectRow(id)
        case .repo(let paths):
            if let hub { hub.selectedRepos = paths } else { model.selectedRepos = paths }
        case .lens(let lens): setLens(lens)
        case .command(.newTask): if let hub { hub.openComposer() } else { IOSComposer.open(app) }
        case .command(.servers): if let hub { hub.managingServers = true } else { app.deactivate() }
        }
    }

    private var epicLoadIdentity: [String] {
        presentation.epicGroups.map { group in
            let owner = hub?.models[group.profile.id] ?? app
            return "\(group.id):\(ObjectIdentifier(owner)):\(owner.activationGeneration):\(group.fingerprint)"
        }
    }
    private var lens: HerdLens { hub?.lens ?? model.lens }
    private var activeRepos: Set<String> { hub == nil ? model.activeRepos : presentation.repos }
    private var collapsedStages: Set<HerdStage> { hub?.collapsedStages ?? model.collapsedStages }
    private var statusFilter: IOSHerdStatus? { hub.map(\.statusFilter) ?? localStatus }
    private var herdLayout: Binding<IOSHerdLayout> {
        Binding(get: { hub?.herdLayout ?? localLayout }, set: {
            if let hub { hub.herdLayout = $0 } else { localLayout = $0 }
        })
    }
    private var collapsedRepos: Set<String> {
        hub?.collapsedRepos ?? Set((try? JSONDecoder().decode([String].self, from: localCollapsedRepos)) ?? [])
    }
    private func toggleRepoCollapsed(_ key: String) {
        if let hub { hub.toggleRepoCollapsed(key) } else {
            var collapsed = collapsedRepos
            if !collapsed.insert(key).inserted { collapsed.remove(key) }
            localCollapsedRepos = (try? JSONEncoder().encode(collapsed.sorted())) ?? Data()
        }
    }
    private func pickStatus(_ status: IOSHerdStatus?) {
        if let hub { hub.pickStatus(status) } else { localStatus = localStatus == status ? nil : status }
    }
    private var statusEmpty: String? {
        statusFilter.map { status in
            activeRepos.isEmpty ? L.t("herd_status_filter_empty", status.label)
                : L.t("herd_status_repo_filter_empty", status.label,
                    Set(activeRepos.map { ($0 as NSString).lastPathComponent }).sorted().joined(separator: ", "))
        }
    }
    private var originFilter: IOSSessionOrigin? { hub.map(\.originFilter) ?? localOrigin }
    private func pickOrigin(_ origin: IOSSessionOrigin?) {
        if let hub { hub.pickOrigin(origin) } else { localOrigin = localOrigin == origin ? nil : origin }
    }
    private var presentation: IOSMergedSessionPresentation.Snapshot {
        if let hub {
            return IOSMergedSessionPresentation.snapshot(hub, epics: epicDirectory.epics(owners: hub.models, fallback: app))
        }
        let profile = app.activeProfile ?? ServerProfile(id: UUID(uuidString: "00000000-0000-0000-0000-000000000000")!, name: "", baseURL: URL(string: "https://fixture.invalid")!, mode: .remote, credentialKey: "fixture")
        return IOSMergedSessionPresentation.merge([.init(profile: profile, groups: model.groups,
            sessions: app.store?.sessions ?? model.sessions, rendered: (app.store?.sessions ?? model.sessions).map(model.rendered),
            git: herd?.git ?? [:], finished: queues?.finishedSessions ?? [], owed: merge?.snapshot.owed ?? [],
            remote: app.store?.remoteSessions ?? [], repos: app.store?.repos ?? [],
            reviewing: Set((app.store?.sessions ?? model.sessions).filter {
                herd?.isReviewing($0.id) == true || app.extension(PlanModel.self)?.reviewing.contains($0.id) == true
            }.map(\.id)))], selectedRepos: model.activeRepos, lens: model.lens,
            origin: localOrigin, statusFilter: localStatus)
    }
    private func setLens(_ value: HerdLens) { if let hub { hub.setLens(value) } else { model.lens = value } }
    private func toggleRepo(_ paths: Set<String>) {
        if let hub { hub.toggleRepo(paths) } else { model.selectedRepos = model.activeRepos == paths ? [] : paths }
    }
    private func toggleCollapsed(_ stage: HerdStage) { if let hub { hub.toggleCollapsed(stage) } else { model.toggleCollapsed(stage) } }
    private func selectRow(_ id: IOSSessionIdentity) { if let hub { hub.select(id) } else { select(id.sessionID) } }
    private var doneModels: [QueuesModel] {
        guard lens == .done, scenePhase == .active else { return [] }
        return (hub?.connected ?? [app]).compactMap { $0.extension(QueuesModel.self) }
    }
    private var recapModels: [ActionsModel] {
        guard lens == .done, scenePhase == .active else { return [] }
        return (hub?.connected ?? [app]).compactMap { $0.extension(ActionsModel.self) }
    }
    private var upNextModels: [QueuesModel] {
        guard lens == .next, scenePhase == .active else { return [] }
        return (hub?.connected ?? [app]).compactMap { $0.extension(QueuesModel.self) }
    }
    private var queues: QueuesModel? { app.extension(QueuesModel.self) }
    private var herd: HerdSignals? { app.extension(HerdSignals.self) }
    private var merge: MergeModel? { app.extension(MergeModel.self) }
    private var owedCount: String {
        (hub?.connected ?? [app]).allSatisfy { $0.extension(MergeModel.self)?.settled == true && $0.extension(MergeModel.self)?.error == nil } ? String(presentation.owed.count) : "—"
    }
    private var owed: [PostMergeSteps] { presentation.owed.map(\.record) }
    /// PRs the server put in the "ready to merge" band, over every connected server.
    private var readyPrCount: Int {
        (hub?.connected ?? [app]).reduce(0) { $0 + UpNextPrPresentation.readyCount(UpNextPrs.parse($1.extension(QueuesModel.self)?.upNext)) }
    }
    private var selectionIDs: [String] {
        (hub?.connected ?? [app]).flatMap { owner -> [String] in
            let prefix = "\(ObjectIdentifier(owner))-"
            return Self.listedSessions(of: owner).map { prefix + $0.id }
        }
    }
    /// Every session a server lists: its own, those it mirrors from connected machines (#2768)
    /// and its finished ones.
    private static func listedSessions(of owner: AppModel) -> [Session] {
        var sessions: [Session] = owner.store?.sessions ?? []
        sessions += owner.store?.remoteSessions ?? []
        sessions += owner.extension(QueuesModel.self)?.finishedSessions ?? []
        if let session = owner.extension(QueuesModel.self)?.notificationSession { sessions.append(session) }
        return sessions
    }

    private func content(now: Int) -> some View {
        let chips = presentation.chips
        let snapshot = presentation
        let groups = snapshot.groups
        let epicGroups = snapshot.epicGroups.filter {
            epicDirectory.showsSessionless($0, owner: hub?.models[$0.profile.id] ?? app)
        }
        let showCli = SessionBadges.showsCli(for: (snapshot.epicGroups.flatMap(\.rows) + groups.flatMap(\.rows)).map(\.session))
        let band = epicsBand
        return VStack(spacing: 0) {
            HStack(spacing: 10) { header; Spacer(minLength: 0); settingsMenu }
                .padding(.horizontal, 12).padding(.vertical, 5)
                .background(SessionListStyle.panel)
                .overlay(alignment: .bottom) { Rectangle().fill(SessionListStyle.brightLine).frame(height: 1) }
            ForEach(hub?.connected ?? [app], id: \.activeProfile?.id) { owner in
                if let store = owner.store {
                    HostStatusButton(store: store, serverName: owner.activeProfile?.name)
                        .id(ObjectIdentifier(store))
                        .font(.caption)
                }
            }
            if !layout.bottomBar { lensStrip }
            if lens == .all || lens == .ready || statusFilter != nil {
                IOSHerdGroupBar(layout: herdLayout, status: statusFilter,
                    showSwitch: lens == .all || lens == .ready, clear: { pickStatus(nil) })
            }
            if layout.repoRail, (chips.count >= 2 || !activeRepos.isEmpty) { repoRail(chips) }
            if IOSSessionOrigin.offered(lens: lens, filter: originFilter, counts: snapshot.originCounts) {
                originRail(snapshot.originCounts)
            }
            if let limits = model.limits {
                let warnings = UsageMeter.bars(limits).filter { $0.pct > 50 }
                if !warnings.isEmpty {
                    VStack(alignment: .leading, spacing: 3) {
                        ForEach(warnings) { bar in
                            Label(UsageMeter.warning(bar), systemImage: "exclamationmark.triangle")
                                .foregroundStyle(bar.pct > 90 ? SessionListStyle.red : SessionListStyle.amber)
                        }
                    }
                    .sessionFont(label: true).padding(.horizontal, 12).padding(.vertical, 6)
                    .accessibilityIdentifier("session-usage-warning")
                }
            }
            List {
                if let refreshError { Text(verbatim: refreshError).foregroundStyle(SessionListStyle.red).sessionFont() }
                if layout.bottomBar, layout.menuLenses.contains(lens) {
                    Text(verbatim: L.t(lens.labelKey).uppercased()).sessionFont(label: true, weight: .semibold)
                        .foregroundStyle(SessionListStyle.amber).accessibilityAddTraits(.isHeader)
                        .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
                }
                // The band leads the list in every landing state (#4288), so an epic Shepherd is still
                // landing sits above the queued work that waits for it.
                if lens != .done, lens != .owed {
                    completedEpicsSection(band, now: now)
                    IOSSucceededEpicsSection(owners: hub?.connected ?? [app], repos: activeRepos, now: now)
                }
                switch lens {
                case .all, .ready:
                    if groups.isEmpty, epicGroups.isEmpty,
                       hub?.hasLoadedList ?? (app.store?.connection == .live) {
                        empty(statusEmpty ?? originFilter.map { IOSSessionOrigin.emptyText($0, lens: lens, repos: activeRepos) }
                            ?? SidebarCopy.empty(lens: lens, repos: activeRepos))
                    }
                    ForEach(epicGroups) { group in
                        let owner = hub?.models[group.profile.id] ?? app
                        let digest = epicDirectory.digest(group, owner: owner)
                        let control = group.remote == nil ? epicDirectory.control(group, owner: owner) : nil
                        let header = IOSEpicGroupHeader(group: group, summary: epicDirectory.summary(group, owner: owner),
                            digest: digest, collapsed: collapsedEpics.contains(group.id), now: now,
                            toggle: { if !collapsedEpics.insert(group.id).inserted { collapsedEpics.remove(group.id) } },
                            open: group.remote == nil ? { epicSheet = IOSEpicSelection(group: group) } : nil, control: control,
                            openSession: { id in selectRow(.init(profileID: group.profile.id, sessionID: id)) })
                        if let control {
                            header.modifier(IOSEpicConfirmation(control: control, enabled: epicSheet == nil))
                                .task(id: ObjectIdentifier(control)) { await control.observe() }
                        } else { header }
                        if !collapsedEpics.contains(group.id) {
                            ForEach(group.rows) { row in
                                if row.mirrored {
                                    mirroredCard(row, now: now, leading: 22, inEpic: true, chain: chain(row, digest))
                                } else {
                                    card(row, showCli: showCli, now: now, leading: 22, inEpic: true, chain: chain(row, digest))
                                }
                            }
                            if let digest {
                                // In All without an origin filter, children whose session ended keep their open PR
                                // here (#4254) instead of folding away.
                                let reviews = group.remote == nil && lens == .all && originFilter == nil
                                    ? IOSEpicPolicy.archivedReviews(digest.epic, sessions: owner.store?.sessions ?? [],
                                        mirrored: owner.store?.remoteSessions ?? []) : []
                                ForEach(reviews) { review in
                                    IOSEpicArchivedReviewRow(review: review)
                                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 10))
                                        .listRowBackground(IOSEpicRailBackground()).listRowSeparator(.hidden)
                                }
                                let fold = digest.fold(shown: Set(group.rows.compactMap {
                                    digest.child(session: $0.session.id, host: $0.mirrored ? $0.session.host?.instanceId : nil,
                                        issue: $0.session.issueNumber)?.number
                                } + reviews.map(\.issue)))
                                if fold.count > 0 {
                                    IOSEpicFoldRow(fold: fold, parent: group.parentNumber,
                                        expanded: expandedFolds.contains(group.id),
                                        toggle: { if !expandedFolds.insert(group.id).inserted { expandedFolds.remove(group.id) } },
                                        open: group.remote == nil ? { epicSheet = IOSEpicSelection(group: group) } : nil)
                                        .listRowInsets(EdgeInsets(top: 0, leading: 22, bottom: 0, trailing: 10))
                                        .listRowBackground(IOSEpicRailBackground()).listRowSeparator(.hidden)
                                }
                            }
                        }
                    }
                    if herdLayout.wrappedValue == .repo {
                        IOSHerdRepoSections(sections: IOSMergedSessionPresentation.repoSections(snapshot),
                            collapsed: collapsedRepos, status: statusFilter, toggle: toggleRepoCollapsed,
                            pickStatus: { pickStatus($0) },
                            card: { card($0, showCli: showCli, now: now, repoLayout: true) },
                            mirroredCard: { mirroredCard($0, now: now, repoLayout: true) })
                        if let merged = groups.first(where: { $0.stage == .merged }),
                           !merged.rows.isEmpty, merged.rows.allSatisfy({ canWrite(owner(for: $0)) }) {
                            HStack {
                                Text(verbatim: L.t("herd_repo_actions_scope")).foregroundStyle(SessionListStyle.muted)
                                Spacer(minLength: 6)
                                clearMergedButton(merged.rows)
                            }
                            .sessionFont(label: true)
                            .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
                        }
                    } else {
                        ForEach(groups) { group in
                            if let heading = group.heading {
                                groupHeader(group.stage, title: heading, rows: group.rows)
                            }
                            if group.stage == .active || !collapsedStages.contains(group.stage) {
                                ForEach(group.rows) { row in
                                    if row.mirrored { mirroredCard(row, now: now) } else { card(row, showCli: showCli, now: now) }
                                }
                            }
                        }
                    }
                    // #3016: open settles no listed row carries, under the lifecycle groups.
                    ForEach(snapshot.pendingSettles) { settle in
                        IOSPendingSettleRow(settle: settle)
                            .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
                            .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
                    }
                case .done:
                    Picker(L.t("herd_done_view_label"), selection: $doneViewEpics) {
                        Text(verbatim: L.t("herd_done_view_sessions")).tag(false)
                        Text(verbatim: L.t("herd_done_view_epics")).tag(true)
                    }
                    .pickerStyle(.segmented)
                    .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
                    if doneViewEpics {
                        IOSEpicHistoryView(owners: hub?.connected ?? [app], repos: activeRepos, now: now)
                    } else {
                        let sessions = presentation.finished
                        if doneModels.contains(where: { $0.isLoadingDone || (!$0.hasLoadedDone && !$0.doneLoadFailed) }), sessions.isEmpty {
                            ProgressView(L.t("common_loading"))
                        } else if doneModels.contains(where: { $0.doneLoadFailed }) {
                            Text(L.t("native_error_offline")).foregroundStyle(SessionListStyle.red)
                            Button(L.t("common_retry")) { Task { await refresh() } }
                        } else if sessions.isEmpty {
                            empty(originFilter.map { IOSSessionOrigin.emptyText($0, lens: lens, repos: activeRepos) }
                                ?? L.t("herd_done_empty"))
                        }
                        ForEach(sessions) { row in card(row, showCli: SessionBadges.showsCli(for: sessions.map(\.session)), now: now) }
                    }
                case .next:
                    if let hub, hub.connected.count > 1 { IOSMergedNextRows(hub: hub, repos: activeRepos, select: selectRow) }
                    else { IOSUpNextRows(model: queues, repos: activeRepos, filter: .of([app]), select: select) }
                case .owed: IOSMergedOwedRows(rows: presentation.owed, owners: hub?.models ?? [:], fallback: app, showServers: (hub?.connected.count ?? 1) > 1, select: selectRow)
                }
            }
            .confirmationDialog(Text(verbatim: pendingLand?.confirmation.prompt ?? ""),
                isPresented: Binding(get: { pendingLand != nil }, set: { if !$0 { pendingLand = nil } }),
                titleVisibility: .visible, presenting: pendingLand) { item in
                Button(L.t("integrated_epics_land_confirm")) {
                    item.owner.extension(CompletedEpicsModel.self)?.land(item.epic)
                }
                Button(L.t("common_cancel"), role: .cancel) {}
            } message: { item in
                Text(verbatim: [item.confirmation.message, item.confirmation.migrationWarning]
                    .compactMap { $0 }.joined(separator: "\n\n"))
            }
            .listStyle(.plain)
            .scrollContentBackground(.hidden)
            .listRowSpacing(6)
            .environment(\.defaultMinListRowHeight, 0)
            .foregroundStyle(SessionListStyle.ink)
            .onScrollGeometryChange(for: CGFloat.self) { -($0.contentOffset.y + $0.contentInsets.top) } action: { _, distance in
                guard !commandSheetOpen, !commandRefreshing else { commandPull = IOSCommandBarPull(); return }
                commandPull.update(distance: distance)
            }
            .onScrollPhaseChange { old, phase, context in
                guard !commandSheetOpen, !commandRefreshing else { commandPull = IOSCommandBarPull(); return }
                if phase == .interacting {
                    commandPull.begin(distance: -(context.geometry.contentOffset.y + context.geometry.contentInsets.top))
                } else if old == .interacting {
                    switch commandPull.release() {
                    case .search: openCommandBar()
                    case .reload: refreshFromCommandBar()
                    case .idle: break
                    }
                }
            }
            .overlay(alignment: .top) {
                if commandPull.distance > 8, commandPull.interacting, !commandSheetOpen {
                    Label(L.t(commandPull.stage.labelKey), systemImage: "magnifyingglass")
                        .sessionFont().padding(.horizontal, 14).padding(.vertical, 9)
                        .background(SessionListStyle.panel, in: Capsule())
                        .overlay { Capsule().stroke(SessionListStyle.brightLine) }
                        .padding(.top, 8).allowsHitTesting(false).accessibilityHidden(true)
                }
            }
            .sensoryFeedback(.selection, trigger: commandPull.stage)
            .accessibilityAction(named: L.t("commandbar_title")) { openCommandBar() }
            .accessibilityAction(named: L.t("native_detail_refresh")) { refreshFromCommandBar() }
        }
    }

    private func lensButton(_ lens: HerdLens, bottom: Bool) -> some View {
        SessionLensButton(lens: lens, selected: self.lens == lens, bottom: bottom,
            owedCount: owedCount, owedAccessibilityValue: owedAccessibilityValue, readyPrCount: readyPrCount) { setLens(lens) }
    }

    private var lensStrip: some View {
        HStack(spacing: 0) {
            ScrollView(.horizontal) {
                HStack(spacing: 0) {
                    ForEach(layout.stripLenses, id: \.self) { lensButton($0, bottom: false) }
                }
            }
            .scrollIndicators(.never)
            if app.liveRequestAudit == nil { newTaskButton(bottom: false) }
        }
        .accessibilityLabel(L.t("herd_lenses_label"))
        .accessibilityIdentifier("herd-lenses-top")
    }

    private var bottomBar: some View {
        HStack(spacing: 0) {
            ForEach(layout.stripLenses, id: \.self) { lensButton($0, bottom: true) }
            Button { showingRepos = true } label: {
                VStack(spacing: 4) {
                    Image(systemName: "folder").accessibilityHidden(true)
                    Text(verbatim: L.t("actionbar_backlog").uppercased())
                        .fixedSize(horizontal: false, vertical: true)
                }
                .sessionFont(label: true, weight: .medium)
                .foregroundStyle(activeRepos.isEmpty ? SessionListStyle.ink : SessionListStyle.amber)
                .padding(.horizontal, 4).padding(.vertical, 8)
                .frame(minWidth: 44, maxWidth: .infinity, minHeight: 48)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(L.t("repo_switcher_label"))
            .accessibilityValue(Set(activeRepos.map { ($0 as NSString).lastPathComponent }).sorted().joined(separator: ", "))
            .accessibilityIdentifier("show-repos")
            if app.liveRequestAudit == nil { newTaskButton(bottom: true) }
        }
        .background(SessionListStyle.panel.ignoresSafeArea(edges: .bottom))
        .overlay(alignment: .top) { Rectangle().fill(SessionListStyle.brightLine).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L.t("herd_lenses_label"))
        .accessibilityIdentifier("herd-lenses-bottom")
    }

    private func newTaskButton(bottom: Bool) -> some View {
        Button { if let hub { hub.openComposer() } else { IOSComposer.open(app) } } label: {
            VStack(spacing: 4) {
                Image(systemName: "plus").accessibilityHidden(true)
                Text(verbatim: L.t("actionbar_new_task_short").uppercased())
                    .fixedSize(horizontal: false, vertical: true)
            }
            .sessionFont(label: true, weight: .semibold)
            .foregroundStyle(SessionListStyle.amber)
            .padding(.horizontal, bottom ? 4 : 10).padding(.vertical, 8)
            .frame(minWidth: 44, maxWidth: bottom ? .infinity : nil, minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(hub.map { $0.composeModel == nil } ?? (app.store == nil))
        .accessibilityLabel(L.t("actionbar_new_task"))
        .accessibilityIdentifier("new-task")
    }

    private var header: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 12) { wordmark; tallies }
            VStack(alignment: .leading, spacing: 2) { wordmark; tallies }
        }
    }

    private var wordmark: some View {
        (Text(verbatim: "SHEP").foregroundColor(SessionListStyle.bright)
            + Text(verbatim: "HERD").foregroundColor(SessionListStyle.amber))
            .sessionFont(weight: .semibold)
            .accessibilityLabel("Shepherd")
    }

    private var tallies: some View {
        IOSHerdTallies(tallies: presentation.tallies, status: statusFilter, pick: { pickStatus($0) })
    }

    private var settingsMenu: some View {
        Menu {
            ForEach(layout.menuLenses, id: \.self) { lens in
                Button { setLens(lens) } label: {
                    if lens == .owed {
                        Text(verbatim: "\(L.t(lens.labelKey)) · \(owedCount)")
                    } else { Text(verbatim: L.t(lens.labelKey)) }
                }
                .accessibilityValue(lens == .owed ? owedAccessibilityValue : "")
                .accessibilityAddTraits(self.lens == lens ? .isSelected : [])
                .accessibilityIdentifier("herd-lens-\(lens.rawValue)")
            }
            Divider()
            Button(L.t("reposettings_title")) { showingRepoSettings = true }
                .accessibilityIdentifier("show-repo-settings")
            if IOSPushRegistration.shared.isEnabled {
                Section(L.t("native_ios_push_title")) {
                    // The same server the sign-out below acts on.
                    Text(verbatim: IOSPushRegistration.shared.statusText(for: hub?.focused.store ?? app.store))
                        .accessibilityIdentifier("push-status")
                }
            }
            Button(L.t("native_toolbar_servers")) {
                if let hub { hub.managingServers = true } else { app.deactivate() }
            }
                .accessibilityIdentifier("show-servers")
            Button(L.t("native_toolbar_sign_out")) { Task {
                if let hub { await hub.signOutFocused() } else { await app.signOutActiveReporting() }
            } }
                .accessibilityIdentifier("sign-out")
        } label: {
            HStack(spacing: 3) {
                Image(systemName: "gearshape")
                if layout.bottomBar {
                    Text(verbatim: owedCount).sessionFont(label: true).monospacedDigit()
                        .padding(.horizontal, 3)
                        .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.amber, lineWidth: 0.5) }
                        .accessibilityIdentifier("herd-owed-count")
                }
            }
            .foregroundStyle(SessionListStyle.ink)
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(L.t("topbar_settings_aria"))
        .accessibilityValue(layout.bottomBar ? owedAccessibilityValue : "")
        .accessibilityIdentifier("session-settings")
    }

    private var owedAccessibilityValue: String {
        let merges = (hub?.connected ?? [app]).compactMap { $0.extension(MergeModel.self) }
        if let error = merges.compactMap(\.error).first { return error }
        if merges.count != (hub?.connected.count ?? 1) || merges.contains(where: { !$0.settled }) { return L.t("common_loading") }
        return L.t("native_ios_open_items_count", String(presentation.owed.count))
    }

    private func repoRail(_ chips: [IOSMergedSessionPresentation.Chip]) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                ForEach(chips) { chip in
                    let selected = !activeRepos.isEmpty && chip.paths.isSuperset(of: activeRepos)
                    Button { toggleRepo(chip.paths) } label: {
                        HStack(spacing: 5) {
                            Text(verbatim: chip.name)
                            Text(verbatim: String(chip.count)).monospacedDigit()
                        }
                        .sessionFont(label: true)
                        .foregroundStyle(selected ? SessionListStyle.amber : SessionListStyle.muted)
                        .padding(.horizontal, 8).frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text(verbatim: selected ? L.t("repo_filter_active_aria", chip.name) : L.t("repo_filter_apply_aria", chip.name)))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("repo-chip-\(chip.name)")
                    .contextMenu { repoSettingsMenu(chip.paths) } preview: { repoSettingsPreview(chip.paths) }
                }
            }.padding(.horizontal, 6)
        }
        .scrollIndicators(.never)
        .overlay(alignment: .bottom) { Rectangle().fill(SessionListStyle.line).frame(height: 1) }
        .accessibilityLabel(L.t("repo_switcher_label"))
    }

    /// The origin filter's chip row (#3999): All, Scheduled, Auto-drain, Manual, each with the count
    /// picking it would show. Picking the active chip again clears the filter.
    private func originRail(_ counts: IOSSessionOrigin.Counts) -> some View {
        ScrollView(.horizontal) {
            HStack(spacing: 6) {
                originChip(nil, label: L.t("herd_origin_all"), count: counts.total)
                ForEach(IOSSessionOrigin.allCases) { origin in
                    originChip(origin, label: L.t(origin.labelKey), count: counts[origin])
                }
            }.padding(.horizontal, 6)
        }
        .scrollIndicators(.never)
        .overlay(alignment: .bottom) { Rectangle().fill(SessionListStyle.line).frame(height: 1) }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L.t("herd_origins_label"))
        .accessibilityIdentifier("herd-origin-filter")
    }

    private func originChip(_ origin: IOSSessionOrigin?, label: String, count: Int) -> some View {
        let selected = originFilter == origin
        return Button { pickOrigin(origin) } label: {
            HStack(spacing: 5) {
                Text(verbatim: label)
                Text(verbatim: String(count)).monospacedDigit()
            }
            .sessionFont(label: true)
            .foregroundStyle(selected ? SessionListStyle.amber : SessionListStyle.muted)
            .padding(.horizontal, 8).frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityValue(Text(verbatim: String(count)))
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("origin-chip-\(origin?.rawValue ?? "all")")
    }

    private func repoSettingsMenu(_ paths: Set<String>) -> some View {
        ForEach(hub?.connected ?? [app], id: \.activeProfile?.id) { owner in
            ForEach((owner.store?.repos ?? []).filter { paths.contains($0.path) }, id: \.path) { repo in
                repoSettingsButton(owner: owner, path: repo.path)
            }
        }
    }

    private func repoSettingsButton(owner: AppModel, path: String) -> some View {
        let title = L.t("reposettings_title") + " · " + (owner.activeProfile?.name ?? "")
        return Button(title) { repoSettings = IOSRepoSettingsControl(owner: owner, path: path) }
    }

    private func repoSettingsPreview(_ paths: Set<String>) -> some View {
        VStack(alignment: .leading) {
            ForEach(hub?.connected ?? [app], id: \.activeProfile?.id) { owner in
                ForEach((owner.store?.repos ?? []).filter { paths.contains($0.path) }, id: \.path) { repo in
                    IOSRepoSettingsPreview(owner: owner, path: repo.path)
                }
            }
        }
    }

    private func groupHeader(_ stage: HerdStage, title: String, rows: [IOSMergedSessionPresentation.Row]) -> some View {
        let collapsed = collapsedStages.contains(stage)
        return HStack(spacing: 0) {
            Button { toggleCollapsed(stage) } label: {
                HStack(spacing: 6) {
                    Image(systemName: collapsed ? "chevron.right" : "chevron.down")
                    Text(verbatim: title.uppercased())
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(.isHeader)
            .accessibilityValue(collapsed ? L.t("native_ios_group_collapsed") : L.t("native_ios_group_expanded"))
            .accessibilityIdentifier("herd-group-\(stage.rawValue)")
            if stage == .merged, !rows.isEmpty, rows.allSatisfy({ canWrite(owner(for: $0)) }) {
                clearMergedButton(rows)
            }
            if IOSSessionListPresentation.groupHelp(stage) != nil {
                Button { explanationTitle = title; explainingStage = stage } label: {
                    Image(systemName: "info.circle")
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: L.t("newtask_info_aria", title)))
                .accessibilityIdentifier("herd-group-info-\(stage.rawValue)")
            }
        }
        .sessionFont(label: true, weight: .medium)
        .foregroundStyle(SessionListStyle.blue)
        .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 6))
        .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
    }

    private func clearMergedButton(_ rows: [IOSMergedSessionPresentation.Row]) -> some View {
        Button { Task { await prepareClearMerged(rows) } } label: {
            Text(verbatim: L.t("herd_clear_merged_action").uppercased())
                .padding(.horizontal, 8).frame(minHeight: 44).contentShape(Rectangle())
        }
        .buttonStyle(.plain).foregroundStyle(SessionListStyle.amber).disabled(clearMergedBusy)
        .accessibilityHint(Text(verbatim: L.t("herd_clear_merged_title")))
        .accessibilityIdentifier("herd-clear-merged")
    }

    private func card(_ row: IOSMergedSessionPresentation.Row, showCli: Bool, now: Int, leading: CGFloat = 10,
                      inEpic: Bool = false, chain: EpicChain? = nil, repoLayout: Bool = false) -> some View {
        let session = row.session
        let app = hub?.models[row.profile.id] ?? app
        let model = app.extension(SidebarModel.self) ?? model
        let herd = app.extension(HerdSignals.self)
        let presentation = IOSSessionListPresentation.card(session, displayed: model.rendered(session),
            git: herd?.git[session.id], verdict: herd?.verdicts[session.id], reviewing: herd?.isReviewing(session.id) ?? false,
            block: model.block(for: session.id), recap: recap(for: session.id, app: app), activity: herd?.activity[session.id],
            questionsUnanswered: app.extension(PlanModel.self)?.questionsUnanswered(session.id) ?? false,
            planGate: app.extension(PlanModel.self)?.gates[session.id],
            planReviewing: app.extension(PlanModel.self)?.reviewing.contains(session.id) ?? false,
            showCli: showCli, repoAutopilotDefault: herd?.repoAutopilotDefault(session.repoPath), now: now)
        return SessionCardView(card: presentation, selected: app.selectedSessionID == session.id,
            serverName: IOSMergedSessionPresentation.serverHint(row.profile, connectedCount: hub?.connected.count ?? 1),
            rowID: (hub?.connected.count ?? 1) > 1 ? "\(row.profile.id)-\(session.id)" : nil, chain: chain,
            stageTag: repoLayout ? row.stageTagKey.map { L.t($0) } : nil,
            stageTagTint: row.status == .merge ? SessionListStyle.green : SessionListStyle.muted,
            integrated: row.integrated) { selectRow(row.id) }
            .modifier(IOSSessionSwipeActions(session: session))
            .environment(app)
            .listRowInsets(EdgeInsets(top: 0, leading: leading, bottom: 0, trailing: 10))
            .listRowBackground(IOSEpicRailBackground(rail: inEpic)).listRowSeparator(.hidden)
    }

    private func chain(_ row: IOSMergedSessionPresentation.Row, _ digest: EpicDigest?) -> EpicChain? {
        guard let digest, let child = digest.child(session: row.session.id,
            host: row.mirrored ? row.session.host?.instanceId : nil, issue: row.session.issueNumber) else { return nil }
        return digest.chain(child.number)
    }

    private func owner(for row: IOSMergedSessionPresentation.Row) -> AppModel { hub?.models[row.profile.id] ?? app }
    private func canWrite(_ owner: AppModel) -> Bool { owner.store != nil && owner.allowsTerminalInput && owner.liveRequestAudit == nil }

    /// Reads each affected server's clear-merged preview before the confirmation opens, so its
    /// caution covers exactly these rows. A failed preview is named rather than read as "no
    /// leftovers"; nothing is cleared until the operator confirms.
    private func prepareClearMerged(_ rows: [IOSMergedSessionPresentation.Row]) async {
        guard !clearMergedBusy else { return }
        clearMergedBusy = true
        defer { clearMergedBusy = false }
        var previews: [UUID: ClearMergedPreview] = [:]
        for (profileID, serverRows) in Dictionary(grouping: rows, by: { $0.profile.id }) {
            guard let store = owner(for: serverRows[0]).store else { continue }
            previews[profileID] = try? await store.client.previewClearMerged()
        }
        clearMergedCaution = IOSClearMergedCaution.derive(rows, previews: previews, multiServer: (hub?.connected.count ?? 1) > 1)
        clearingMerged = rows
    }

    /// Decommissions the merged group per server. Each server re-validates the ids against
    /// its own merged set, so a stale list can never archive a still-live session.
    private func clearMerged(_ rows: [IOSMergedSessionPresentation.Row]) async {
        guard !clearMergedBusy else { return }
        clearMergedBusy = true
        defer { clearMergedBusy = false }
        refreshError = nil
        for (_, serverRows) in Dictionary(grouping: rows, by: { $0.profile.id }) {
            let owner = owner(for: serverRows[0])
            guard canWrite(owner), let store = owner.store else { continue }
            do {
                _ = try await store.client.clearMergedSessions(body: .init(ids: serverRows.map(\.session.id)))
                try? await store.refresh()
            } catch {
                refreshError = "\(L.t("toast_clear_merged_failed")): \(ShepherdErrorCopy.message(error))"
            }
        }
    }

    /// A session mirrored from a connected machine: read-only, so no swipe actions and none of
    /// this server's per-session signals.
    private func mirroredCard(_ row: IOSMergedSessionPresentation.Row, now: Int, leading: CGFloat = 10,
                              inEpic: Bool = false, chain: EpicChain? = nil, repoLayout: Bool = false) -> some View {
        let app = hub?.models[row.profile.id] ?? app
        return SessionCardView(card: IOSSessionListPresentation.card(row.session, displayed: row.session, now: now),
            selected: app.selectedSessionID == row.session.id,
            serverName: IOSMergedSessionPresentation.serverHint(row.profile, connectedCount: hub?.connected.count ?? 1),
            rowID: (hub?.connected.count ?? 1) > 1 ? "\(row.profile.id)-\(row.session.id)" : nil, chain: chain,
            stageTag: repoLayout ? row.stageTagKey.map { L.t($0) } : nil,
            stageTagTint: row.status == .merge ? SessionListStyle.green : SessionListStyle.muted,
            integrated: row.integrated) { selectRow(row.id) }
            .environment(app)
            .listRowInsets(EdgeInsets(top: 0, leading: leading, bottom: 0, trailing: 10))
            .listRowBackground(IOSEpicRailBackground(rail: inEpic)).listRowSeparator(.hidden)
    }

    private func empty(_ text: String) -> some View {
        Text(verbatim: text).sessionFont().foregroundStyle(SessionListStyle.muted)
            .padding(.vertical, 20).listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
    }

    private func recap(for id: String, app: AppModel) -> Recap? {
        let live = app.extension(ActionsModel.self)?.recap(for: id)
        let cached = app.extension(QueuesModel.self)?.recap(for: id)
        if let cached, cached.updatedAt > (live?.updatedAt ?? -1) { return cached }
        return live ?? cached
    }

    private func refresh() async {
        refreshError = nil
        for owner in hub?.connected ?? [app] { owner.extension(CompletedEpicsModel.self)?.invalidate() }
        if let hub, hub.connected.count > 1 {
            hub.refreshServers()
            Task { await epicDirectory.load(presentation.epicGroups, owners: hub.models, fallback: app, force: true) }
            return
        }
        let tasks = (hub?.connected ?? [app]).map { owner in
            Task { @MainActor () -> String? in
                let generation = owner.activationGeneration
                do { try await owner.store?.refresh() }
                catch {
                    guard generation == owner.activationGeneration, !Task.isCancelled else { return nil }
                    return ShepherdErrorCopy.message(error)
                }
                guard generation == owner.activationGeneration, !Task.isCancelled else { return nil }
                await owner.extension(ReadOnlySidebarRecovery.self)?.refresh()
                return nil
            }
        }
        for task in tasks { if let error = await task.value { refreshError = error } }
        await epicDirectory.load(presentation.epicGroups, owners: hub?.models ?? [:], fallback: app, force: true)
    }
}

// MARK: - Epics to land (#2857)

extension SessionListView {
    /// One epic to land and the server it belongs to: every action goes to that server.
    fileprivate struct EpicToLand: Identifiable {
        let owner: AppModel
        let profile: ServerProfile?
        let epic: CompletedEpic
        let status: CompletedEpicStatus
        var id: String { "\(profile?.id.uuidString ?? "-")|\(CompletedEpicsBand.key(epic))" }
    }

    fileprivate struct EpicsBand {
        let rows: [EpicToLand]
        let waiting: Int
    }

    /// The land confirmation, bound to the server and row it was opened for.
    struct PendingLand: Identifiable {
        let id: String
        let owner: AppModel
        let epic: CompletedEpic
        let confirmation: CompletedEpicCard.Confirmation
    }

    /// Every connected server's rows in the repo filter: ready, then your turn, then quiet, then
    /// done; each server's newest-first order breaks ties.
    fileprivate var epicsBand: EpicsBand {
        let repos = activeRepos
        var rows: [EpicToLand] = []
        for owner in hub?.connected ?? [app] {
            guard let model = owner.extension(CompletedEpicsModel.self) else { continue }
            for epic in model.landingEpics where repos.isEmpty || repos.contains(epic.repoPath) {
                rows.append(.init(owner: owner, profile: owner.activeProfile, epic: epic, status: model.status(epic)))
            }
        }
        let sorted = rows.enumerated().sorted { a, b in
            a.element.status.sortOrder != b.element.status.sortOrder
                ? a.element.status.sortOrder < b.element.status.sortOrder : a.offset < b.offset
        }.map(\.element)
        return EpicsBand(rows: sorted, waiting: sorted.filter { $0.status.needsOperator }.count)
    }

    @ViewBuilder
    fileprivate func completedEpicsSection(_ band: EpicsBand, now: Int) -> some View {
        if !band.rows.isEmpty {
            let collapsed = epicsBandCollapsed ?? CompletedEpicsBand.collapsedByDefault(waiting: band.waiting)
            IOSCompletedEpicsHeader(count: band.rows.count, waiting: band.waiting, collapsed: collapsed,
                toggle: { epicsBandCollapsed = !collapsed }, explain: { showingEpicsHelp = true })
                .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 10))
                .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
            if let error = epicsError {
                Button { clearEpicsError() } label: {
                    Text(verbatim: error).sessionFont(label: true).foregroundStyle(SessionListStyle.red)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("herd-epics-to-land-error")
                .listRowInsets(EdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 10))
                .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
            }
            if !collapsed {
                let firstWaiting = band.rows.first(where: { $0.status.needsOperator })?.id
                ForEach(band.rows) { row in
                    epicCard(row, expanded: expandedEpicCards[row.id] ?? (row.id == firstWaiting), now: now)
                }
            }
        }
    }

    private func epicCard(_ row: EpicToLand, expanded: Bool, now: Int) -> some View {
        let model = row.owner.extension(CompletedEpicsModel.self)
        let card = model?.card(row.epic, now: now) ?? CompletedEpicCard(row.epic, now: now)
        let canAct = canWrite(row.owner)
        return IOSCompletedEpicCardView(card: card,
            serverName: row.profile.flatMap {
                IOSMergedSessionPresentation.serverHint($0, connectedCount: hub?.connected.count ?? 1)
            },
            expanded: expanded, childrenExpanded: expandedEpicChildren.contains(row.id), canAct: canAct,
            starting: model?.starting.contains(CompletedEpicsBand.key(row.epic)) ?? false,
            toggle: { expandedEpicCards[row.id] = !expanded },
            toggleChildren: {
                if !expandedEpicChildren.insert(row.id).inserted { expandedEpicChildren.remove(row.id) }
            },
            perform: { performEpic($0, row: row, card: card) })
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                if canAct {
                    Button { model?.dismiss(row.epic) } label: {
                        Label(L.t("integrated_epics_dismiss"), systemImage: "eye.slash")
                    }
                    .tint(SessionListStyle.slate)
                }
            }
            .listRowInsets(EdgeInsets(top: 0, leading: 10, bottom: 0, trailing: 10))
            .listRowBackground(SessionListStyle.background).listRowSeparator(.hidden)
    }

    private func performEpic(_ action: CompletedEpicCard.Action, row: EpicToLand, card: CompletedEpicCard) {
        let model = row.owner.extension(CompletedEpicsModel.self)
        switch action {
        case .land:
            guard let confirmation = card.confirmation else { return }
            pendingLand = PendingLand(id: row.id, owner: row.owner, epic: row.epic, confirmation: confirmation)
        case .repairCi: model?.repairCi(row.epic)
        case .resolveConflicts: model?.resolveConflicts(row.epic)
        case .ackMigrations: model?.ackMigrations(row.epic)
        case .dismiss: model?.dismiss(row.epic)
        case .openURL(let url): openURL(url)
        case .openSession(let id):
            if let profile = row.profile { selectRow(.init(profileID: profile.id, sessionID: id)) } else { select(id) }
        }
    }

    /// The last failed action, else a failed re-read of rows already shown.
    private var epicsError: String? {
        let models = (hub?.connected ?? [app]).compactMap { $0.extension(CompletedEpicsModel.self) }
        if let error = models.compactMap({ $0.actionError }).first { return error }
        return models.contains { $0.loadFailed && !$0.epics.isEmpty } ? L.t("native_epics_load_failed") : nil
    }

    private func clearEpicsError() {
        for owner in hub?.connected ?? [app] { owner.extension(CompletedEpicsModel.self)?.clearError() }
    }
}
