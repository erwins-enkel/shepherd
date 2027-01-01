import ShepherdAppCore
import Foundation
import Observation
import ShepherdKit
import SwiftUI

struct PlanTabView: View {
    let session: Session
    let model: PlanModel
    let writer: PlanTabWriter
    let answerWriter: QuestionFormWriter?
    var isCurrent: @MainActor () -> Bool = { true }

    var body: some View {
        PlanTabInstance(session: session, model: model, writer: writer,
                        answerWriter: answerWriter, isCurrent: isCurrent)
            .id(Identity(session: session.id, host: session.host?.instanceId, model: ObjectIdentifier(model)))
    }

    private struct Identity: Hashable {
        let session: String
        let host: String?
        let model: ObjectIdentifier
    }
}

private struct PlanTabInstance: View {
    let session: Session
    let answerWriter: QuestionFormWriter?
    @State private var actions: PlanTabActions

    init(session: Session, model: PlanModel, writer: PlanTabWriter,
         answerWriter: QuestionFormWriter?, isCurrent: @escaping @MainActor () -> Bool) {
        self.session = session
        self.answerWriter = answerWriter
        _actions = State(initialValue: PlanTabActions(session: session, model: model,
                                                     writer: writer, isCurrent: isCurrent))
    }

    var body: some View {
        PlanTabBody(actions: actions, answerWriter: answerWriter)
            .task(id: actions.readKey) { await actions.loadPlan() }
            .onChange(of: session) { _, value in actions.session = value; actions.reconcile() }
            .onChange(of: actions.reviewing, initial: true) { _, _ in actions.reconcile() }
            .onChange(of: actions.gate) { _, _ in actions.reconcile() }
            .onChange(of: actions.model.releasedGates) { _, _ in actions.reconcile() }
            .onDisappear { actions.teardown() }
    }
}

struct PlanTabBody: View {
    @Bindable var actions: PlanTabActions
    var answerWriter: QuestionFormWriter?

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    environments.id("plan-top")
                    if actions.shown.state == .changed {
                        Text(L.t("planpanel_current_unreviewed")).foregroundStyle(.orange)
                            .accessibilityIdentifier("plan-current-unreviewed")
                    } else if actions.edited {
                        Text(L.t("planpanel_edited_note")).foregroundStyle(.orange)
                    }
                    plan
                    if let gate = actions.gate { verdict(gate) }
                    if let note = actions.chip.statusNote(stalled: actions.stalled) { Text(verbatim: note) }
                    if actions.heldAtCap {
                        Text(actions.stalled ? L.t("planpanel_review_at_cap") : L.t("planpanel_review_at_cap_no_resume"))
                    }
                    if actions.planUnavailable { Text(L.t("planpanel_review_plan_unavailable")) }
                    if let key = actions.outcome { Text(verbatim: L.t(key)).accessibilityIdentifier("plan-review-outcome") }
                    if actions.stalled { stallActions }
                    if let key = actions.quotaOutcome { Text(verbatim: L.t(key)) }
                    footer
                    if let key = actions.planNote ?? actions.releaseNote {
                        Text(verbatim: L.t(key)).foregroundStyle(.orange)
                            .accessibilityIdentifier("plan-release-note")
                    }
                    if actions.unread {
                        Button(L.t("planpanel_read_current")) {
                            actions.readCurrent()
                            proxy.scrollTo("plan-top", anchor: .top)
                        }.accessibilityIdentifier("plan-read-current")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            .accessibilityIdentifier("detail-tab-plan")
            .confirmationDialog(L.t("planpanel_go"), isPresented: $actions.confirming, titleVisibility: .visible) {
                Button(L.t("planpanel_go")) { Task { await actions.release() } }
                Button(L.t("common_cancel"), role: .cancel) { actions.cancelConfirmation() }
            } message: {
                Text(verbatim: actions.confirmationMessage)
            }
        }
    }

    private var environments: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: L.t("planpanel_env_plan") + ": " + PlanEnvironment.label(
                provider: actions.session.agentProvider?.rawValue ?? "claude",
                model: actions.session.model, effort: actions.session.effort))
            Text(verbatim: L.t("planpanel_env_review") + ": " + PlanEnvironment.reviewer(
                live: actions.model.reviewerEnv[actions.session.id], gate: actions.gate))
        }
        .font(.caption).foregroundStyle(.secondary)
        .accessibilityLabel(L.t("planpanel_env_aria"))
    }

    @ViewBuilder private var plan: some View {
        // The other blocks describe the plan that was approved, not the edited one on screen.
        let changed = actions.shown.state == .changed
        let blocks = (actions.gate?.blocks ?? []).filter { !changed || $0.value13 != nil }
        if !blocks.isEmpty {
            Text(L.t("planpanel_proposed_caption")).font(.caption)
            VisualBlocksView(blocks: blocks, answerContext: actions.answerContext, answerWriter: answerWriter)
        }
        // Blocks supplement the plan (often with questions); they do not replace its full text.
        // Match PlanPanel so Go never hides the plan it will release.
        if actions.shown.state == .draft { Text(L.t("planpanel_draft_unreviewed")).font(.caption) }
        if !actions.shown.text.isEmpty {
            PlanMarkdownView(source: actions.shown.text)
        } else { Text(verbatim: L.t(actions.emptyPlanKey)) }
    }

    private func verdict(_ gate: PlanGate) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L.t("planpanel_verdict")).font(.headline)
            if let code = gate.summaryCode {
                Text(code.known == .membraneLaunch ? L.t("planpanel_membrane_launch") : L.t("planpanel_no_verdict"))
            } else if !gate.summary.isEmpty { Text(verbatim: gate.summary) }
            if !gate.body.isEmpty { PlanMarkdownView(source: gate.body) }
            if !gate.findings.isEmpty {
                Text(L.t("planpanel_findings")).font(.headline)
                ForEach(Array(gate.findings.enumerated()), id: \.offset) { _, finding in
                    HStack(alignment: .firstTextBaseline) {
                        Text(verbatim: "•").accessibilityHidden(true)
                        Text(verbatim: finding)
                    }
                }
            }
        }
        .textSelection(.enabled)
    }

    private var stallActions: some View {
        HStack {
            Button(actions.quotaBusy == true ? L.t("planpanel_quota_resuming") : L.t("planpanel_quota_resume")) {
                Task { await actions.quota(resume: true) }
            }.accessibilityIdentifier("plan-quota-resume")
            Button(actions.quotaBusy == false ? L.t("planpanel_quota_dismissing") : L.t("planpanel_quota_dismiss")) {
                Task { await actions.quota(resume: false) }
            }.accessibilityIdentifier("plan-quota-dismiss")
        }.disabled(actions.quotaBusy != nil || actions.inFlight)
    }

    private var reviewLabel: String {
        guard actions.inFlight else { return L.t("planpanel_review_now") }
        let live = actions.model.reviewerEnv[actions.session.id]
        guard live?.provider != nil || actions.gate?.reviewerProvider != nil else { return L.t("planpanel_reviewing") }
        return L.t("planpanel_reviewing_env", PlanEnvironment.reviewer(live: live, gate: actions.gate))
    }

    private var footer: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                if actions.canReview {
                    Button {
                        Task { await actions.review() }
                    } label: {
                        HStack {
                            if actions.inFlight { ProgressView().controlSize(.small) }
                            Text(verbatim: reviewLabel)
                        }
                    }
                    .disabled(actions.inFlight || actions.quotaBusy != nil)
                    .help(actions.reviewBlock == .approved ? L.t("planpanel_review_already_approved") : reviewLabel)
                    .accessibilityIdentifier("plan-review")
                }
                if actions.canRelease {
                    Button(L.t("planpanel_go")) { actions.requestConfirmation() }
                        .disabled(actions.inFlight || actions.quotaBusy != nil || actions.holdsGo)
                        .accessibilityIdentifier("plan-go")
                }
            }
            if actions.reviewBlock == .approved { Text(L.t("planpanel_review_already_approved")) }
            if let gate = actions.gate, !gate.approved, gate.decision.known == .changesRequested, gate.round < gate.cap {
                Text(verbatim: L.t("plangate_review_spends_round", String(gate.round), String(gate.cap)))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
