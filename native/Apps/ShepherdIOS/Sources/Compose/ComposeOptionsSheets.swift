import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct ComposeBranchSheet: View {
    @Bindable var model: ComposeModel
    var body: some View {
        Form {
            Picker(L.t("newtask_branch_label"), selection: Binding(get: { model.repoBranches.baseBranch }, set: { model.repoBranches.baseBranch = $0 })) {
                ForEach(model.repoBranches.baseOptions, id: \.self) { branch in Text(verbatim: branch).tag(branch) }
            }.accessibilityIdentifier("compose.branch")
            TextField(L.t("newtask_branch_placeholder"), text: Binding(get: { model.repoBranches.baseBranch }, set: { model.repoBranches.baseBranch = $0 })).textInputAutocapitalization(.never).autocorrectionDisabled()
            if model.repoBranches.baseMissing {
                Text(verbatim: L.t("newtask_readiness_base_missing"))
                Button(L.t("newtask_init_commit")) { Task { await model.repoBranches.repairInitialCommit() } }
                    .disabled(model.repoBranches.repairingBase)
            }
            if let error = model.repoBranches.error { Text(verbatim: error) }
        }.navigationTitle(L.t("newtask_branch_label"))
    }
}
enum ComposeSandboxCopy {
    static func name(_ profile: Components.Schemas.SandboxProfile) -> String {
        switch profile {
        case .trusted: L.t("sandbox_profile_trusted")
        case .standard: L.t("sandbox_profile_standard")
        case .autonomous: L.t("sandbox_profile_autonomous")
        }
    }
    /// Compact chip copy; nil means the inherited repo default has not loaded yet.
    static func chip(_ profile: Components.Schemas.SandboxProfile?) -> String {
        switch profile {
        case .trusted: L.t("native_compose_sandbox_chip_trusted")
        case .standard: L.t("native_compose_sandbox_chip_standard")
        case .autonomous: L.t("native_compose_sandbox_chip_autonomous")
        case nil: L.t("native_compose_sandbox_chip_default")
        }
    }
}
struct ComposeEngineSheet: View {
    @Environment(AppModel.self) private var app
    @Bindable var model: ComposeModel
    var body: some View {
        Form {
            Picker(L.t("newtask_agent_provider_label"), selection: Binding(get: { model.provider }, set: { model.selectProviderManually($0) })) {
                ForEach([AgentProvider.claude, .codex], id: \.self) { provider in
                    Text(verbatim: L.t(provider == .claude ? "agent_provider_claude" : "agent_provider_codex")).tag(provider).disabled(!model.allowsProvider(provider))
                }
            }.accessibilityIdentifier("compose.engine")
            if model.showsRepoDefaultProvider {
                Text(verbatim: L.t("newtask_agent_provider_repo_default")).font(.caption).foregroundStyle(.secondary)
                    .accessibilityIdentifier("compose.engine.repoDefault")
            }
            Picker(L.t("newtask_model_label"), selection: $model.model) {
                ForEach(["default"] + ComposeRunConfig.pickerModels(model.provider, current: model.model, fableAvailable: model.runDefaults.fableAvailable, mythosAvailable: model.runDefaults.mythosAvailable), id: \.self) { value in
                    Text(verbatim: ModelGuidance.optionLabel(provider: model.provider, model: value)).tag(value)
                }
            }.accessibilityIdentifier("compose.model")
            Picker(L.t("newtask_effort_label"), selection: $model.effort) {
                ForEach(["default"] + ComposeRunConfig.providerEfforts(model.provider, model: model.model), id: \.self) { effort in
                    Text(verbatim: effortLabel(effort)).tag(effort)
                }
            }.accessibilityIdentifier("compose.effort")
            ForEach(Array(ComposeCapacity.rows(SessionSignals.usageLimits(for: app)).enumerated()), id: \.offset) { _, row in
                ForEach(row.windows, id: \.key) { window in
                    VStack(alignment: .leading) {
                        Text(verbatim: ComposeCapacity.code(row.provider, key: window.key) + " · " + window.copy())
                        ProgressView(value: window.remainingPct, total: 100).tint(window.tint)
                    }.opacity(row.opacity)
                }
            }
            Toggle(plain(L.t("newtask_guard_plan_gate")), isOn: Binding(get: { model.planGateEnabled }, set: { model.planGateEnabled = $0; model.planGateTouched = true }))
                .disabled(model.modeLocked).accessibilityIdentifier("compose.planGate")
            if model.executionEffortShown {
                // #3434: plan at the effort above, switch to this one for this session at Go.
                Picker(L.t("newtask_execution_effort_label"), selection: $model.executionEffort) {
                    ForEach(["default"] + ComposeRunConfig.providerEfforts(model.provider, model: model.model), id: \.self) { effort in
                        Text(verbatim: effort == "default" ? L.t("execution_effort_same_as_planning") : effortLabel(effort)).tag(effort)
                    }
                }.accessibilityIdentifier("compose.executionEffort")
                    .accessibilityHint(L.t("tooltip_execution_effort_summary"))
                Text(verbatim: L.t("tooltip_execution_effort_summary") + " " + L.t("tooltip_execution_effort_fail_body"))
                    .font(.caption)
            }
            Toggle(plain(L.t("newtask_guard_autopilot")), isOn: Binding(get: { model.autopilotEnabled }, set: { model.autopilotEnabled = $0; model.autopilotTouched = true }))
                .disabled(model.modeLocked).accessibilityIdentifier("compose.autopilot")
            if let explanation = model.guardExplanation { Text(verbatim: plain(explanation)).font(.caption) }
            Picker(L.t("newtask_sandbox_label"), selection: $model.sandboxProfile) {
                Text(verbatim: model.inheritedSandboxProfile.map { L.t("native_compose_sandbox_default_resolved", ComposeSandboxCopy.name($0)) } ?? L.t("newtask_sandbox_default"))
                    .tag(Optional<Components.Schemas.SandboxProfile>.none)
                Text(verbatim: L.t("sandbox_profile_trusted")).tag(Optional(Components.Schemas.SandboxProfile.trusted))
                Text(verbatim: L.t("sandbox_profile_standard")).tag(Optional(Components.Schemas.SandboxProfile.standard))
                Text(verbatim: L.t("sandbox_profile_autonomous")).tag(Optional(Components.Schemas.SandboxProfile.autonomous)).disabled(model.sandboxLocked)
            }.accessibilityIdentifier("compose.sandbox")
            Text(verbatim: L.t("newtask_sandbox_hint")).font(.caption)
            if model.provider == .codex { Text(verbatim: L.t("newtask_agent_provider_codex_alpha_note")).font(.caption) }
            if model.provider == .codex, let store = app.store, store.settings?.defaultCodexSpeed != nil {
                IOSCodexSpeedDefaultSection(owner: app, store: store).id(app.activationGeneration)
            }
        }.navigationTitle(L.t("newtask_agent_provider_label"))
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
    private func plain(_ text: String) -> String { text.replacingOccurrences(of: #"\[\[[^|\[\]]+\|([^\[\]]+)\]\]"#, with: "$1", options: .regularExpression) }
}
struct ComposeSourceSheet: View {
    @Bindable var model: ComposeModel
    let commands: Bool
    let dismiss: () -> Void
    @State private var query = ""
    var commandProvider: AgentProvider { model.commandProvider(at: model.prompt.endIndex) }
    var body: some View {
        List {
            if !commands {
                DisclosureGroup(L.t("issue_filter_heading")) {
                    Picker(L.t("upnext_filter_scope_heading"), selection: $model.filter.scope) {
                        ForEach(IssueFilterSettings.Scope.allCases, id: \.self) { Text(verbatim: $0.label).tag($0) }
                    }
                    Picker(L.t("upnext_filter_forks_heading"), selection: $model.filter.forks) {
                        ForEach(IssueFilterSettings.Forks.allCases, id: \.self) { Text(verbatim: $0.label).tag($0) }
                    }
                    Toggle(L.t("issues_filter_active_label"), isOn: $model.filter.hideActive)
                    Toggle(L.t("issues_filter_subissues_label"), isOn: $model.filter.hideSubIssues)
                    Toggle(L.t("issues_filter_blocked_label"), isOn: $model.filter.hideBlocked)
                    Picker(L.t("issues_filter_author_heading"), selection: $model.filter.author) {
                        Text(verbatim: L.t("issues_filter_author_all")).tag(nil as String?)
                        ForEach(model.authors, id: \.self) { Text(verbatim: $0).tag(Optional($0)) }
                    }
                    ForEach(model.labels, id: \.self) { label in
                        Toggle(isOn: Binding(get: { model.filter.labels.contains(label) }, set: { if $0 { model.filter.labels.insert(label) } else { model.filter.labels.remove(label) } })) { Text(verbatim: label) }
                    }
                }
            }
            if model.loading { ProgressView().accessibilityLabel(L.t("common_loading")) }
            else if commands {
                if let error = model.commandsError(for: commandProvider) { Text(verbatim: error) }
                let options = ComposeModel.commandMatches(model.commands(for: commandProvider), query: query)
                if options.isEmpty { Text(verbatim: L.t("promptsources_no_commands")) }
                ForEach(Array(options.enumerated()), id: \.offset) { _, command in
                    Button {
                        model.pickCommand(command, caret: model.prompt.endIndex); dismiss()
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: command.displayName ?? command.name)
                            Text(verbatim: command.description).font(.caption).foregroundStyle(.secondary)
                        }.frame(minHeight: 44)
                    }.disabled(!ComposeModel.isInsertable(command))
                    .accessibilityIdentifier("compose.command.\(command.name)")
                }
            } else if model.issuesFailed { Text(verbatim: L.t("common_issues_load_failed")) }
            else if model.listing?.slug == nil { Text(verbatim: L.t("promptsources_no_github")) }
            else {
                let visible = model.filteredIssues.visible.filter { query.isEmpty || $0.title.localizedCaseInsensitiveContains(query) || String($0.number).contains(query.replacingOccurrences(of: "#", with: "")) }
                if visible.isEmpty { Text(verbatim: model.filteredEmptyMessage ?? L.t("issuespanel_no_match")) }
                ForEach(visible, id: \.number) { issue in
                    Button {
                        if ComposeModel.trigger(in: model.prompt, caret: model.prompt.endIndex)?.symbol == "#" { model.pickIssueFromSearch(issue, caret: model.prompt.endIndex) }
                        else { model.pickIssue(issue) }
                        dismiss()
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: "#\(issue.number) · \(issue.title)")
                            if model.epicParents.contains(issue.number) { Label(L.t("upnext_pill_epic"), systemImage: "square.stack.3d.up").font(.caption) }
                            Text(verbatim: issue.labels.joined(separator: " · ")).font(.caption).foregroundStyle(.secondary)
                        }.frame(minHeight: 44)
                    }.accessibilityIdentifier("compose.issue.\(issue.number)")
                }
            }
        }.searchable(text: $query, prompt: L.t(commands ? "promptsources_commands_filter" : "promptsources_filter_placeholder"))
            .navigationTitle(L.t("promptsources_title"))
            .task { await model.loadSources(); if commands { await model.loadCommands(provider: commandProvider) } }
    }
}
