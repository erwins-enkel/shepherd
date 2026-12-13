import ShepherdAppCore
import ShepherdKit
import SwiftUI

/// The same card and actions for a session here or on a connected machine.
struct HerdSessionRow: View {
    @Environment(AppModel.self) private var app
    @Environment(\.visualUpdatesPaused) private var paused
    let session: Session
    let now: Int
    let display: (Session) -> Session
    let block: (String) -> BlockReason?
    let showCli: Bool
    let contextMenu: SessionContextController

    var body: some View {
        let sidebar = app.extension(SidebarModel.self)
        let plan = app.extension(PlanModel.self)
        let herd = app.extension(HerdSignals.self)
        let inputs = HerdCardInputs(session: session, status: display(session).status,
            now: now, activity: paused ? nil : herd?.activity[session.id], hold: sidebar?.hold(for: session.id),
            gate: plan?.gates[session.id], reviewing: plan?.reviewing.contains(session.id) ?? false,
            recap: app.extension(ActionsModel.self)?.recap(for: session.id),
            repoFiltered: sidebar?.activeRepos == [session.repoPath],
            slot: app.extension(HeavySlotModel.self)?.entry(for: session),
            block: block(session.id), showCli: showCli, selected: app.selectedSessionID == session.id,
            signals: HerdRowSignals.Signals(session: session, herd: herd))
        HerdCard(inputs: inputs, contextMenu: contextMenu).equatable()
    }
}

/// Read the shared dictionaries above the equality boundary. Only the affected card
/// needs to format copy, classify badges and rebuild its controls for a new frame.
struct HerdCardInputs: Equatable {
    let session: Session
    let status: SessionStatus
    let now: Int
    let activity: SessionActivitySignal?
    let hold: HoldReason?
    let gate: PlanGate?
    let reviewing: Bool
    let recap: Recap?
    let repoFiltered: Bool
    let slot: HeavySlotEntry?
    let block: BlockReason?
    let showCli: Bool
    let selected: Bool
    let signals: HerdRowSignals.Signals

    var displayed: Session {
        var copy = session
        copy.status = status
        return copy
    }
}

private struct HerdCard: View, Equatable {
    @Environment(AppModel.self) private var app
    let inputs: HerdCardInputs
    let contextMenu: SessionContextController

    nonisolated static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.inputs == rhs.inputs && lhs.contextMenu === rhs.contextMenu
    }

    var body: some View {
        let session = inputs.session
        VStack(alignment: .leading, spacing: 3) {
            let content = SessionRowContent(session: session, activity: inputs.activity,
                hold: inputs.hold, gate: inputs.gate, planReviewing: inputs.reviewing,
                recap: inputs.recap, now: inputs.now)
            HStack(alignment: .top, spacing: 4) {
                SessionRow(session: inputs.displayed, content: content,
                    onRepoFilter: { app.extension(SidebarModel.self)?.toggleRepo(session.repoPath, additive: false) },
                    repoFiltered: inputs.repoFiltered)
                    .modifier(SettingsStatusShape(status: inputs.status))
                Menu {
                    SessionContextMenuItems(session: session, controller: contextMenu)
                } label: {
                    Label(L.t("cardmenu_label"), systemImage: "ellipsis")
                        .labelStyle(.iconOnly)
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .frame(width: 20, height: 22)
                .help(L.t("cardmenu_label"))
                .accessibilityLabel(L.t("cardmenu_label"))
                .accessibilityIdentifier("session-menu-\(session.id)")
            }
            if let slot = inputs.slot {
                HeavySlotLine(entry: slot)
            }
            // Row predicates read the raw session, matching UnitRowRight;
            // the display-status upgrade belongs only to SessionRow.
            if let plan = app.extension(PlanModel.self) {
                HStack {
                    PlanGateBadgeView(session: session, model: plan, allowView: false, isSidebar: true) {
                        app.selectedSessionID = session.id
                        plan.openPlan(session.id)
                    }
                    if SessionSignals.planQuestionsUnanswered(session.id) {
                        Button(L.t("hold_cta_answer")) {
                            app.selectedSessionID = session.id
                            plan.openPlan(session.id)
                        }
                        .buttonStyle(ShepherdSidebarButtonStyle(primary: true))
                        .help(L.t("hold_cta_answer_title"))
                        .accessibilityIdentifier("plan-answer-\(session.id)")
                    }
                }
            }
            HerdRowSignals(inputs: inputs, contextMenu: contextMenu)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(inputs.selected ? ShepherdPalette.sel : ShepherdPalette.panel,
            in: RoundedRectangle(cornerRadius: 6))
        .overlay { RoundedRectangle(cornerRadius: 6)
            .stroke(inputs.selected ? ShepherdPalette.lineBright : ShepherdPalette.line,
                lineWidth: 1) }
        // The closure's own `session` is the target — a right-click does not select the
        // card, so nothing here may read the selection.
        .contextMenu { SessionContextMenuItems(session: session, controller: contextMenu) }
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .listRowInsets(EdgeInsets(top: 3, leading: 8, bottom: 3, trailing: 8))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("herd-session-\(session.id)")
        .tag(session.id)
    }
}
