import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Continue in place or move the work. The command owner snapshots the choice and
/// dispatches exactly one operation; this view owns only the controls.
struct IOSContinueWithSheet: View {
    let session: Session
    @Bindable var state: IOSSessionActionState
    @Environment(AppModel.self) private var app

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(verbatim: session.name).foregroundStyle(ComposePalette.muted)
                    if let continuation = state.continuation {
                        IOSContinueWithFields(actions: continuation, options: $state.continueOptions,
                            defaults: ComposeRunConfig.defaults(from: app.store?.settings))
                            .disabled(state.busy || !state.allowsWrites)
                    }
                    IOSActionFeedback(error: state.error, busy: state.busy)
                    if !state.allowsWrites {
                        Text(L.t("native_ios_actions_read_only")).foregroundStyle(ComposePalette.muted)
                    }
                    Button { Task { await state.confirmContinueWith() } } label: {
                        Text(verbatim: confirmTitle).frame(maxWidth: .infinity)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .buttonStyle(IOSActionButtonStyle()).disabled(!state.canConfirmContinue)
                    .accessibilityIdentifier("continue.confirm")
                }
                .sessionFont().foregroundStyle(ComposePalette.ink).padding(16)
            }
            .background(ComposePalette.bg)
            .navigationTitle(L.t("experiment_replace_title")).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) {
                Button(L.t("common_cancel"), action: state.dismiss).disabled(state.busy).frame(minHeight: 44)
            } }
        }
        .tint(ComposePalette.amber).preferredColorScheme(.dark)
        .interactiveDismissDisabled(state.busy)
        .presentationDetents([.large])
        .task { await state.loadContinueWith() }
    }

    private var confirmTitle: String {
        if let target = state.continueOptions.target { L.t("experiment_move_confirm", target.name) }
        else { L.t("experiment_replace_confirm") }
    }
}

private struct IOSContinueWithFields: View {
    @Bindable var actions: ComposeActions
    @Binding var options: ContinueWithOptions
    let defaults: ComposeRunConfig.Defaults

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Picker(L.t("newtask_agent_provider_label"), selection: $actions.provider) {
                ForEach([AgentProvider.claude, .codex], id: \.self) { provider in
                    Text(verbatim: L.t(provider == .claude ? "agent_provider_claude" : "agent_provider_codex")).tag(provider)
                }
            }.frame(minHeight: 44).accessibilityIdentifier("continue.provider")
            Picker(L.t("newtask_model_label"), selection: $actions.model) {
                ForEach(["default"] + ComposeRunConfig.pickerModels(actions.provider, current: actions.model,
                    fableAvailable: defaults.fableAvailable, mythosAvailable: defaults.mythosAvailable), id: \.self) { model in
                    Text(verbatim: ModelGuidance.optionLabel(provider: actions.provider, model: model)).tag(model)
                }
            }.frame(minHeight: 44).accessibilityIdentifier("continue.model")
            Picker(L.t("newtask_effort_label"), selection: $actions.effort) {
                ForEach(actions.efforts, id: \.self) { effort in
                    Text(verbatim: effortLabel(effort)).tag(effort)
                }
            }.frame(minHeight: 44).accessibilityIdentifier("continue.effort")
            Text(verbatim: L.t("experiment_continue_scope"))
                .foregroundStyle(ComposePalette.muted).fixedSize(horizontal: false, vertical: true)
            Picker(L.t("experiment_continue_handoff_label"), selection: $actions.handoff) {
                Text(verbatim: L.t("experiment_continue_mode_resume")).tag(ComposeReplaceRequest.HandoffModePayload.resume)
                Text(verbatim: L.t("experiment_continue_mode_summarize")).tag(ComposeReplaceRequest.HandoffModePayload.summarize)
            }.frame(minHeight: 44).accessibilityIdentifier("continue.handoff")
            if !options.machines.isEmpty {
                machinePicker
                if options.target != nil {
                    Text(verbatim: L.t("experiment_move_note"))
                        .foregroundStyle(ComposePalette.muted).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .pickerStyle(.menu)
    }

    private var machinePicker: some View {
        let current = options.machines.first { $0.instanceId == options.pick }
        return StableMenu(value: options.machines.map { "\(options.label($0))|\($0.instanceId == options.pick)" }) {
            ForEach(options.machines, id: \.instanceId) { host in
                Button { options.pick = host.instanceId } label: {
                    if host.instanceId == options.pick { Label(options.label(host), systemImage: "checkmark") }
                    else { Text(verbatim: options.label(host)) }
                }
            }
        } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: L.t("experiment_machine_label"))
                Spacer(minLength: 0)
                Text(verbatim: current.map(options.label) ?? "")
                    .multilineTextAlignment(.trailing).fixedSize(horizontal: false, vertical: true)
                Image(systemName: "chevron.down").accessibilityHidden(true)
            }
            .frame(minHeight: 44).padding(.horizontal, 10)
            .overlay { RoundedRectangle(cornerRadius: 6).stroke(ComposePalette.line) }
        }.equatable()
            .accessibilityLabel(L.t("experiment_machine_label"))
            .accessibilityValue(current.map(options.label) ?? "")
            .accessibilityIdentifier("continue.machine")
    }

    private func effortLabel(_ effort: String) -> String {
        switch effort {
        case "low": L.t("effort_label_low")
        case "medium": L.t("effort_label_medium")
        case "high": L.t("effort_label_high")
        case "xhigh": L.t("effort_label_xhigh")
        case "max": L.t("effort_label_max")
        case "ultra": L.t("effort_label_ultra")
        default: L.t("effort_default")
        }
    }
}

/// Held moves may archive their source before answering. This notice is hosted by
/// RootView, so leaving that source's detail cannot discard the result.
struct IOSContinuationNotice: View {
    @Bindable var outcome: ActionBarOutcome

    var body: some View {
        if let note = outcome.note {
            HStack(alignment: .top, spacing: 8) {
                IOSActionFeedback(note: note)
                Spacer(minLength: 0)
                Button { outcome.note = nil } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }
                .accessibilityLabel(L.t("common_close"))
                .accessibilityIdentifier("continue.notice.close")
            }
            .padding(.leading, 12).background(SessionListStyle.background)
            .foregroundStyle(SessionListStyle.ink)
            .accessibilityIdentifier("continue.notice")
        }
    }
}
