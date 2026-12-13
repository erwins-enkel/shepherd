import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// All detail command entry points share one state; only the persistent header
/// owns command sheets, so switching tabs cannot dismiss a pending command.
struct IOSSessionChromeActions: View {
    enum Placement { case menu, inline, recap, feedback }
    let session: Session
    let placement: Placement
    var continueOnly = false
    @Environment(AppModel.self) private var app
    var body: some View {
        if let controller = app.extension(IOSSessionActions.self), let store = app.store {
            let state = controller.state(for: session)
            if !continueOnly || state.offersContinueWith {
                IOSSessionChromeActionContent(session: session, state: state, repos: store.repos,
                    recap: app.extension(ActionsModel.self)?.recap(for: session.id),
                    canMerge: state.canMerge(session, git: MergeInputs.git(app), reviewing: MergeInputs.reviewing(app, session.id)),
                    placement: placement, continueOnly: continueOnly, git: MergeInputs.git(app)[session.id],
                    verdict: app.extension(HerdSignals.self)?.verdicts[session.id],
                    reviewing: MergeInputs.reviewing(app, session.id),
                    planReviewing: app.extension(PlanModel.self)?.reviewing.contains(session.id) ?? false,
                    alive: app.extension(HerdSignals.self)?.agentAlive(session.id),
                    activity: app.extension(HerdSignals.self)?.activity[session.id])
                .task(id: placement == .inline ? state.steerLogRefreshKey : nil) {
                    if placement == .inline { await state.refreshSteers() }
                }
                .onAppear {
                    if placement == .menu, let note = app.extension(ActionsModel.self)?.consumeOutcomeNote(forSessionID: session.id) {
                        state.outcome.note = .success(note)
                    }
                }
            }
        }
    }
}

@MainActor
enum IOSSessionHeaderActions {
    /// Same source as the old rail's menu, including editor and archived actions.
    static func actions(_ state: IOSSessionActionState) -> [SessionAction] { state.actions }
}

struct IOSSessionChromeActionContent: View {
    let session: Session
    @Bindable var state: IOSSessionActionState
    let repos: [Repo]
    let recap: Recap?
    let canMerge: Bool
    let placement: IOSSessionChromeActions.Placement
    var continueOnly = false
    var git: GitState?
    var verdict: ReviewVerdict?
    var reviewing = false
    var planReviewing = false
    var alive: Bool?
    var activity: SessionActivitySignal?
    @State private var showsRecap = false
    @Environment(\.iosShowArtifactInChat) private var showArtifactInChat

    var body: some View {
        switch placement {
        case .menu:
            menu
                .sheet(item: continueOnly ? state.sheetBinding([.continueWith]) : $state.sheet) { sheet in
                    switch sheet {
                    case .merge: IOSMergeConfirmationSheet(session: session, state: state)
                    case .decommission: IOSDecommissionSheet(session: session, state: state)
                    case .continueWith: IOSContinueWithSheet(session: session, state: state)
                    default: IOSActionEditorSheet(session: session, state: state, repos: repos, kind: sheet)
                    }
                }
                .onDisappear { state.detailDidDisappear() }
        case .feedback:
            IOSActionFeedback(error: state.error, note: state.outcome.note, busy: state.busy)
                .padding(.horizontal, 12)
        case .inline:
            IOSPulseActionStrip(session: session, state: state, git: git, activity: activity, reviewing: reviewing)
            IOSProgressStrip(session: session, state: state, git: git, verdict: verdict, reviewing: reviewing,
                planReviewing: planReviewing, mergeCard: showsMergeCard)
            if let git, showsMergeCard {
                IOSMergeCard(session: session, state: state, git: git, verdict: verdict, reviewing: reviewing, canMerge: canMerge,
                    alive: alive, artifacts: ArtifactRowRules.shown(session.artifacts), artifactActions: artifactActions)
            } else if case .card = ArtifactRowRules.surface(session.artifacts, mergeCard: false) {
                // #3878: without a merge card the newest artifact takes its place.
                IOSArtifactCard(artifacts: ArtifactRowRules.shown(session.artifacts), actions: artifactActions)
                inlineStatus
            } else {
                inlineStatus
            }
        case .recap:
            if let recap {
                Button { showsRecap = true } label: {
                    HStack {
                        Image(systemName: "text.alignleft")
                        Text(verbatim: RecapLine.content(for: recap)?.headline ?? L.t("feat_visual_recap_title"))
                        Spacer(minLength: 0)
                        Image(systemName: "chevron.up")
                    }.frame(minHeight: 44)
                }.buttonStyle(.plain)
                    .accessibilityLabel(L.t("feat_visual_recap_title"))
                    .accessibilityIdentifier("actions-recap")
                    .sheet(isPresented: $showsRecap) { IOSRecapSheet(sessionID: session.id) }
            }
        }
    }
    /// Feedback, read-only copy and Ready, repeated above the footer without a merge card.
    @ViewBuilder private var inlineStatus: some View {
        if state.busy || state.error != nil || state.outcome.note != nil || !state.allowsWrites || primaryReady {
            VStack(alignment: .leading, spacing: 2) {
                IOSActionFeedback(error: state.error, note: state.outcome.note, busy: state.busy)
                if !state.allowsWrites {
                    Text(L.t("native_ios_actions_read_only")).foregroundStyle(SessionListStyle.muted)
                } else if primaryReady {
                    Button { Task { await state.execute(.toggleReady) } } label: {
                        Label(IOSSessionActionState.label(.toggleReady, session: session), systemImage: SessionAction.toggleReady.systemImage)
                            .frame(minHeight: 44)
                    }.disabled(state.busy).accessibilityIdentifier("action-toggleReady")
                }
            }
            .font(.system(.caption)).buttonStyle(.plain).tint(SessionListStyle.amber)
            .padding(.horizontal, 12).padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
    /// The artifact menus' Chat jump and hide (#3879).
    private var artifactActions: IOSArtifactActions {
        .init(showInChat: showArtifactInChat,
              hide: state.allowsWrites ? { [state] in Task { await state.hideArtifacts() } } : nil)
    }
    private var showsMergeCard: Bool { MergeRowRules.visible(git) && session.status.known != .archived }
    private var primaryReady: Bool { state.swipeActions.contains(.toggleReady) }
    private var menu: some View {
        Menu {
            if !continueOnly && canMerge {
                Button(L.t("prbadge_merge"), systemImage: "arrow.triangle.merge", action: state.prepareMerge)
                    .disabled(state.busy || !state.allowsWrites || state.mergeModel.busy)
            }
            ForEach(continueOnly ? [] : IOSSessionHeaderActions.actions(state)) { action in
                Button(role: action == .relaunch ? .destructive : nil) {
                    switch action {
                    case .rename, .amend, .relaunch: state.present(action)
                    default: Task { await state.execute(action) }
                    }
                } label: { Label(IOSSessionActionState.label(action, session: session), systemImage: action.systemImage) }
                    .disabled(state.busy || !state.allowsWrites)
                    .accessibilityHint(action.help(for: session))
                    .accessibilityIdentifier("menu-action-\(action.id)")
            }
            if state.offersContinueWith {
                Button(action: state.presentContinueWith) {
                    Label(L.t("cardmenu_replace_with"), systemImage: SessionContextAction.replace.systemImage)
                }
                .disabled(state.busy || !state.allowsWrites)
                .accessibilityIdentifier("menu-action-replace")
            }
            if !continueOnly && state.canRelaunchTrusted {
                Button(role: .destructive, action: state.presentRelaunchTrusted) {
                    Label(L.t("cardmenu_relaunch_trusted"), systemImage: "lock.open")
                }
                .disabled(state.busy || !state.allowsWrites)
                .accessibilityHint(L.t("native_ios_actions_relaunch_trusted_hint"))
                .accessibilityIdentifier("menu-action-relaunchTrusted")
            }
            if !continueOnly && state.canDecommission {
                Divider()
                Button(role: .destructive, action: state.presentDecommission) {
                    Label(L.t("cardmenu_decommission"), systemImage: "archivebox")
                }
                .disabled(state.busy)
                .accessibilityHint(L.t("viewport_decommission_title"))
                .accessibilityIdentifier("menu-action-decommission")
            }
            if !state.allowsWrites { Text(L.t("native_ios_actions_read_only")) }
        } label: { Image(systemName: "ellipsis").frame(width: 44, height: 44) }
            .buttonStyle(.plain).foregroundStyle(SessionListStyle.ink)
            .accessibilityLabel(L.t("cardmenu_label"))
            .accessibilityIdentifier("actions-menu")
    }
}
