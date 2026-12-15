import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Chat and machine-reported facts for a mirrored session. Session requests go through
/// the coordinator's forwarded routes; no local terminal is attached.
struct IOSRemoteSessionDetailView: View {
    let session: Session
    @State private var explaining = false
    @State private var tab: IOSSessionDetailTab = .chat
    @State private var navigation = IOSPlanNavigation()
    private var plan: IOSSessionPlan { IOSSessionPlan(session: session, app: app) }
    private var chatKey: String {
        IOSChatModel.key(profile: app.activeProfile?.id.uuidString, host: session.host?.instanceId, session: session.id)
    }
    private var chat: IOSChatModel { IOSChatModel.model(for: chatKey) }
    @Environment(AppModel.self) private var app

    private var now: Int { Int(Date.now.timeIntervalSince1970 * 1_000) }

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top) {
                header
                Spacer(minLength: 0)
                IOSSessionChromeActions(session: session, placement: .menu, continueOnly: true)
            }.padding(.horizontal).padding(.top, 8)
            IOSSessionChromeActions(session: session, placement: .feedback)
            if let line = RemoteSessionCopy.disconnectedLine(session, now: now) {
                Text(verbatim: line).sessionFont(label: true).foregroundStyle(SessionListStyle.amber)
                    .padding(8).accessibilityIdentifier("remote-detail-disconnected")
            } else if let store = app.store, let host = session.host, !store.planAvailable(session, queue: true) {
                Text(verbatim: L.t("native_mac_remote_stale", host.name))
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.amber)
            }
            // A mirrored clean terminal has no agent to chat with and no terminal is attached
            // here (#3887): it shows only its facts, without a Chat tab.
            if Self.offersChat(session) {
                plan.buildQueue
                Picker(L.t("remote_detail_status"), selection: $tab) {
                    Text(L.t("viewport_chat_tab")).tag(IOSSessionDetailTab.chat)
                    Text(L.t("native_ios_detail_info")).tag(IOSSessionDetailTab.info)
                    if plan.planSurface != nil {
                        Text(verbatim: plan.planEntryLabel ?? IOSSessionDetailTab.plan.title).tag(IOSSessionDetailTab.plan)
                    }
                }
                .pickerStyle(.segmented).padding()
            }
            IOSGhPermissionStrip(sessionID: session.id)
            IOSSessionCodexSpeed(session: session)
            IOSRemotePulseActionStrip(session: session)
            IOSRemoteMergeCard(session: session)
            IOSReviewFeedbackEntry(session: session)
            if tab == .plan, let surface = plan.planSurface {
                surface
            } else if tab == .chat, Self.offersChat(session) {
                IOSChatView(session: session, model: chat, allowsInput: app.allowsTerminalInput)
            } else { information }
        }
        .background(SessionListStyle.background)
        .navigationTitle(RemoteSessionCopy.qualifiedDesig(session))
        .navigationBarTitleDisplayMode(.inline)
        .preferredColorScheme(.dark)
        .onAppear {
            if navigation.enter(opensPlan: plan.planInitialEntry, tick: plan.openTick),
               plan.planSurface != nil, Self.offersChat(session) { tab = .plan }
        }
        .onChange(of: plan.openTick) { _, tick in
            if navigation.consume(tick: tick), plan.planSurface != nil, Self.offersChat(session) { tab = .plan }
        }
        .onChange(of: plan.planSurface != nil) { _, available in
            if !available && tab == .plan { tab = .chat }
        }
        .sheet(isPresented: $explaining) { explanationSheet }
        .onDisappear {
            chat.stopDictation(); chat.attachments?.teardown(); chat.attachments = nil
            IOSChatModel.release(chatKey)
        }
        .accessibilityIdentifier("remote-session-detail")
    }

    static func offersChat(_ session: Session) -> Bool { session.terminal != true }

    private var information: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                facts
                Text(verbatim: L.t("remote_detail_task").uppercased())
                    .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
                Text(verbatim: session.prompt).sessionFont().foregroundStyle(SessionListStyle.ink)
                    .textSelection(.enabled)
                actions
            }
            .padding()
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: RemoteSessionCopy.qualifiedDesig(session))
                .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            Text(verbatim: session.name).sessionFont(weight: .semibold).foregroundStyle(SessionListStyle.bright)
            HStack(spacing: 8) {
                if let host = session.host {
                    let offline = RemoteSessionCopy.isDisconnected(session.connection)
                    Text(verbatim: (offline ? "⚠ " : "") + host.name)
                        .foregroundStyle(offline ? SessionListStyle.amber : SessionListStyle.slate)
                        .accessibilityLabel(L.t("remote_runs_on", host.name))
                }
                Text(verbatim: SessionStatusStyle.label(session.status))
                    .foregroundStyle(SessionStatusStyle.tint(session.status))
            }
            .sessionFont(label: true, weight: .semibold)
            IOSGhGrantChips(session: session)
        }
    }

    private var facts: some View {
        VStack(alignment: .leading, spacing: 6) {
            fact(L.t("remote_detail_status"), SessionStatusStyle.label(session.status))
            fact(L.t("remote_detail_repo"), (session.repoPath as NSString).lastPathComponent)
            fact(L.t("remote_detail_branch"), session.branch ?? session.baseBranch)
            if let base = session.baseCommit {
                // The commit the machine actually started from (#2763): its origin, not this checkout.
                fact(L.t("remote_detail_base"), "\(session.baseBranch) @ \(base.prefix(7))")
            }
            if session.sandboxDegraded == true {
                fact(L.t("remote_detail_sandbox"), L.t("session_sandbox_degraded_label"))
            }
        }
    }

    private func fact(_ label: String, _ value: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(verbatim: label).foregroundStyle(SessionListStyle.muted)
                .frame(minWidth: 90, alignment: .leading)
            Text(verbatim: value).foregroundStyle(SessionListStyle.ink)
        }
        .sessionFont(label: true)
        .accessibilityElement(children: .combine)
    }

    /// Stop and Archive stay visible but disabled; the info button says why.
    private var actions: some View {
        HStack(spacing: 8) {
            ForEach([L.t("remote_detail_stop"), L.t("remote_detail_archive")],
                    id: \.self) { label in
                Button(label) {}
                    .buttonStyle(.bordered)
                    .disabled(true)
            }
            Button { explaining = true } label: {
                Image(systemName: "info.circle").frame(minWidth: 44, minHeight: 44)
            }
            .accessibilityLabel(L.t("remote_detail_actions_aria"))
            .accessibilityIdentifier("remote-detail-actions-why")
        }
        .sessionFont(label: true)
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L.t("remote_detail_actions_aria"))
    }

    @ViewBuilder
    private var explanationSheet: some View {
        if let host = session.host, let connection = session.connection {
            let explanation = RemoteSessionCopy.explanation(
                host: host, connection: connection, now: now, terminalHere: false)
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(verbatim: explanation.summary)
                        ForEach(explanation.sections) { section in
                            VStack(alignment: .leading, spacing: 3) {
                                Text(verbatim: section.label).sessionFont(weight: .semibold)
                                Text(verbatim: section.text)
                            }
                        }
                    }
                    .sessionFont()
                    .foregroundStyle(SessionListStyle.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding()
                }
                .background(SessionListStyle.background)
                .navigationTitle(explanation.title)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .confirmationAction) {
                    Button(L.t("common_close")) { explaining = false }
                } }
            }
            .presentationDetents([.medium, .large])
            .preferredColorScheme(.dark)
        }
    }
}

/// The merge card on a mirrored session (#4290), as the web's remote detail shows `PrActionRow`
/// (#3957): the PR its machine reports, its prerequisites and the next action. Merge and
/// Decommission go through this server's forwarded routes and run on that machine, behind the same
/// confirmations. While the machine is out of reach the last known facts stay, writes are locked.
struct IOSRemoteMergeCard: View {
    let session: Session
    @Environment(AppModel.self) private var app

    var body: some View {
        if let controller = app.extension(IOSSessionActions.self), let store = app.store,
           Self.offersCard(session, visible: store.visibleSession(id: session.id)),
           let git = MergeInputs.git(app)[session.id], MergeRowRules.visible(git) {
            let state = controller.state(for: session)
            let reviewing = MergeInputs.reviewing(app, session.id)
            IOSMergeCard(session: session, state: state, git: git,
                verdict: app.extension(HerdSignals.self)?.verdicts[session.id], reviewing: reviewing,
                canMerge: state.canMerge(session, git: MergeInputs.git(app), reviewing: reviewing),
                alive: app.extension(HerdSignals.self)?.agentAlive(session.id),
                lockedNote: Self.lockedNote(session))
            .sheet(item: state.sheetBinding([.merge, .decommission])) { sheet in
                if sheet == .merge { IOSMergeConfirmationSheet(session: session, state: state) }
                else { IOSDecommissionSheet(session: session, state: state) }
            }
        }
    }

    /// Only the session the server would forward to: a local session with the same id wins there,
    /// so a mirrored one it shadows (or one another machine also reports) gets no actions here.
    static func offersCard(_ session: Session, visible: Session?) -> Bool {
        guard let host = session.host?.instanceId, session.status.known != .archived else { return false }
        return visible?.host?.instanceId == host
    }

    /// "Actions — unavailable while MacBook is disconnected" in place of the read-only note.
    static func lockedNote(_ session: Session) -> String? {
        guard RemoteSessionCopy.isDisconnected(session.connection), let host = session.host else { return nil }
        return L.t("remote_detail_actions_unavailable_aria", host.name)
    }
}
