import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Shared entry from Settings, repo chips and session rows; servers keep their own repo rows.
struct IOSRepoSettingsDirectory: View {
    let owners: [AppModel]
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            List {
                ForEach(owners, id: \.activeProfile?.id) { owner in
                    Section(owner.activeProfile?.name ?? "") {
                        ForEach(owner.store?.repos ?? [], id: \.path) { repo in
                            IOSRepoSettingsRow(owner: owner, repo: repo)
                        }
                    }
                }
            }
            .navigationTitle(L.t("reposettings_title"))
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L.t("common_close")) { dismiss() } } }
        }.tint(SessionListStyle.amber).preferredColorScheme(.dark)
    }
}

private struct IOSRepoSettingsRow: View {
    let repo: Repo
    @State private var control: IOSRepoSettingsControl
    init(owner: AppModel, repo: Repo) {
        self.repo = repo; _control = State(initialValue: IOSRepoSettingsControl(owner: owner, path: repo.path))
    }
    var body: some View {
        NavigationLink {
            IOSRepoSettingsContent(control: control)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(verbatim: repo.name)
                Text(verbatim: repo.path).font(.caption).foregroundStyle(.secondary)
                if let summary = control.summary { Text(verbatim: summary).font(.caption).foregroundStyle(.secondary) }
                ForEach(control.hints, id: \.self) { Text(verbatim: $0).font(.caption).foregroundStyle(.orange) }
                if let error = control.error { Text(verbatim: error).font(.caption).foregroundStyle(.red) }
            }.frame(minHeight: 44)
        }.task { await control.load() }
    }
}

struct IOSRepoSettingsSheet: View {
    let control: IOSRepoSettingsControl
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        NavigationStack {
            IOSRepoSettingsContent(control: control)
                .toolbar { ToolbarItem(placement: .confirmationAction) { Button(L.t("common_close")) { dismiss() } } }
        }.tint(SessionListStyle.amber).preferredColorScheme(.dark)
    }
}

struct IOSRepoSettingsContent: View {
    typealias Target = IOSRepoSettingsSearch.Target
    let control: IOSRepoSettingsControl
    @State private var query = ""
    @State private var searching = false
    @State private var explanation: IOSExplanation?
    @AccessibilityFocusState private var focused: Target?
    var body: some View {
        ScrollViewReader { proxy in
            form(proxy)
        }
        .searchable(text: $query, isPresented: $searching, prompt: L.t("reposettings_search_label"))
        .navigationTitle(L.t("reposettings_title"))
        .navigationBarTitleDisplayMode(.inline)
        .task { await control.load() }
        .accessibilityIdentifier("repo-settings")
        .sheet(item: $explanation) { item in
            IOSExplanationSheet(explanation: item.explanation) { explanation = nil }
        }
    }

    private func form(_ proxy: ScrollViewProxy) -> some View {
        Form {
            Section {
                Text(verbatim: control.path).font(.caption).textSelection(.enabled)
                if let name = control.owner.activeProfile?.name { Text(verbatim: name).font(.caption).foregroundStyle(.secondary) }
                if let summary = control.summary { Text(verbatim: summary).font(.caption) }
            }
            if let error = control.error {
                Section {
                    Text(verbatim: error).foregroundStyle(.red)
                    Button(L.t("common_retry")) { Task { await control.load() } }.disabled(control.busy || !control.current)
                }
            }
            if !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                results(proxy)
            } else if let config = control.config {
                autonomy(config)
                Section(L.t("reposettings_chain_name")) {
                    ForEach(RepoSettingsForm.AutonomyStep.allCases, id: \.self) { step in
                        let row = LabeledContent(step.name, value: L.t(RepoSettingsForm.shepherdHandles(step, config: config)
                            ? "reposettings_chain_shepherd" : "guardtl_marker_you"))
                        if step == RepoSettingsForm.AutonomyStep.allCases.first {
                            row.id(Target.chain).accessibilityFocused($focused, equals: .chain)
                        } else { row }
                    }
                }
                Section(L.t("reposettings_section_agent")) {
                    Picker(L.t("automation_coding_cli_label"), selection: Binding(
                        get: { config.agentProvider ?? RepoSettingsForm.inherit },
                        set: { value in Task { await control.save(.init(agentProvider: value)) } })) {
                        Text(L.t("automation_coding_cli_inherit")).tag(RepoSettingsForm.inherit)
                        Text(L.t("agent_provider_claude")).tag("claude")
                        Text(L.t("agent_provider_codex")).tag("codex")
                    }
                    .disabled(!control.writable || control.busy)
                    .id(Target.agentProvider).accessibilityFocused($focused, equals: .agentProvider)
                }
                IOSRepoSecretsSection(settings: control, autonomous: RepoSettingsForm.effectiveSandbox(config) == "autonomous")
                    .id(Target.agentSecrets)
                review(config)
                Section(L.t("reposettings_section_merge")) {
                    Picker(L.t("reposettings_merge_mode_name"), selection: Binding(
                        get: { RepoSettingsForm.effectiveMergeMode(config) },
                        set: { value in Task { await control.save(IOSClaudeReviewSettings.mergePatch(value, config: config)) } })) {
                        ForEach(RepoSettingsForm.MergeMode.allCases, id: \.self) { mode in
                            Text(verbatim: IOSRepoSettingsControl.mergeName(mode)).tag(mode)
                                .selectionDisabled(mode == .draft && RepoSettingsForm.isLightweight(config))
                        }
                    }.disabled(!control.writable || control.busy)
                        .id(Target.mergeMode).accessibilityFocused($focused, equals: .mergeMode)
                    stewardDefer(config)
                }
                if config.noPrCi == true && !config.mergeWithoutCi && !RepoSettingsForm.isLightweight(config) {
                    Section(L.t("automation_no_pr_ci_title")) { Text(L.t("automation_no_pr_ci_body")) }
                }
            } else if control.error == nil { ProgressView(L.t("common_loading")) }
            if control.busy && control.config != nil { ProgressView(L.t("common_loading")) }
        }
    }

    /// #4146 (iOS #4189): leave a PR's rebase / CI fixes to Claude's PR Steward while it watches.
    /// Off by default; needs GitHub, so a lightweight repo shows it locked and off.
    private func stewardDefer(_ config: RepoConfig) -> some View {
        let lightweight = RepoSettingsForm.isLightweight(config)
        return Toggle(isOn: Binding(get: { config.claudeShipStewardDefer && !lightweight },
                                    set: { value in Task { await control.save(.init(claudeShipStewardDefer: value)) } })) {
            VStack(alignment: .leading, spacing: 3) {
                Text(L.t("automation_claude_ship_steward_defer_name"))
                Text(L.t(lightweight ? "automation_lightweight_unavailable" : "automation_claude_ship_steward_defer_desc"))
                    .font(.caption).foregroundStyle(.secondary)
            }
        }
        .disabled(!control.writable || control.busy || lightweight)
        .id(Target.stewardDefer).accessibilityFocused($focused, equals: .stewardDefer)
        .accessibilityIdentifier("repo-claude-ship-steward-defer")
    }

    private func review(_ config: RepoConfig) -> some View {
        let lightweight = RepoSettingsForm.isLightweight(config)
        let mode = config.reviewFeedbackMode ?? "autopilot"
        let disabled = !control.writable || control.busy || lightweight
        return Section {
            if IOSClaudeReviewSettings.supported(config) { claudeReview(config) }
            Picker(L.t("reposettings_review_feedback_name"), selection: Binding(
                get: { mode }, set: { value in Task { await control.save(.init(reviewFeedbackMode: value)) } })) {
                ForEach(IOSReviewFeedbackSettings.modes, id: \.self) { mode in
                    Text(verbatim: IOSReviewFeedbackSettings.modeName(mode)).tag(mode)
                }
            }.disabled(disabled)
                .id(Target.reviewFeedbackMode).accessibilityFocused($focused, equals: .reviewFeedbackMode)
            Text(L.t("reposettings_review_feedback_desc")).font(.caption).foregroundStyle(.secondary)
            if lightweight { Text(L.t("automation_lightweight_unavailable")).font(.caption) }
            IOSReviewResolveToggle(isOn: config.reviewFeedbackResolve ?? false) { value in
                Task { await control.save(.init(reviewFeedbackResolve: value)) }
            }
                .disabled(disabled || mode == "off")
                .id(Target.reviewFeedbackResolve).accessibilityFocused($focused, equals: .reviewFeedbackResolve)
            Text(L.t(mode == "off" ? "reposettings_review_resolve_needs_feedback" : "reposettings_review_resolve_desc"))
                .font(.caption).foregroundStyle(.secondary)
            if !lightweight {
                Text(L.t("reposettings_review_bots_name")).font(.subheadline)
                    .id(Target.reviewFeedbackBots).accessibilityFocused($focused, equals: .reviewFeedbackBots)
                IOSReviewFeedbackBotsEditor(bots: config.reviewFeedbackBots ?? IOSReviewFeedbackSettings.presetBots,
                    disabled: disabled || mode == "off") { bots in
                        await control.save(.init(reviewFeedbackBots: bots))
                    }
            }
        } header: { Text(L.t("reposettings_section_review")) }
    }

    /// Claude Code Review replaces the Critic (#4188); hidden on servers that predate the switch.
    @ViewBuilder private func claudeReview(_ config: RepoConfig) -> some View {
        let lock = IOSClaudeReviewSettings.lockReason(config)
        Toggle(isOn: Binding(
            get: { IOSClaudeReviewSettings.isOn(config) },
            set: { value in Task { await control.save(.init(claudeReviewSkipsCritic: value)) } })) {
            Text(L.t("automation_claudereview_name"))
        }
        .disabled(lock != nil || !control.writable || control.busy)
        .id(Target.claudeReviewSkipsCritic).accessibilityFocused($focused, equals: .claudeReviewSkipsCritic)
        .accessibilityIdentifier("repo-settings-claude-review")
        Text(L.t("automation_claudereview_desc")).font(.caption).foregroundStyle(.secondary)
        if let lock { Text(verbatim: lock).font(.caption) }
        Button { explanation = IOSExplanation(explanation: IOSClaudeReviewSettings.explanation()) } label: {
            Label(L.t("native_ios_claudereview_explain"), systemImage: "info.circle").font(.caption)
        }
        .accessibilityIdentifier("repo-settings-claude-review-info")
    }

    /// Results replace the sections; choosing one closes the search and scrolls to its control.
    @ViewBuilder private func results(_ proxy: ScrollViewProxy) -> some View {
        let matches = IOSRepoSettingsSearch.matches(query)
        if matches.isEmpty {
            Section { Text(L.t("reposettings_search_empty")).foregroundStyle(.secondary) }
        } else {
            Section(L.t("reposettings_search_results")) {
                ForEach(matches) { entry in
                    Button { jump(to: entry.target, proxy) } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(verbatim: entry.name).foregroundStyle(.primary)
                            Text(verbatim: entry.section).font(.caption).foregroundStyle(.secondary)
                        }.frame(minHeight: 44, alignment: .leading)
                    }
                    .disabled(control.config == nil)
                    .accessibilityIdentifier("repo-settings-search-\(entry.target.rawValue)")
                }
            }
        }
    }

    private func jump(to target: Target, _ proxy: ScrollViewProxy) {
        query = ""; searching = false
        Task { @MainActor in
            // Let the form rebuild its sections before scrolling to the anchor.
            await Task.yield()
            withAnimation { proxy.scrollTo(target, anchor: .top) }
            focused = target
        }
    }

    private func autonomy(_ config: RepoConfig) -> some View {
        Section {
            Text(L.t("reposettings_autonomy_desc")).font(.caption).foregroundStyle(.secondary)
                .id(Target.autonomy).accessibilityFocused($focused, equals: .autonomy)
            ForEach(RepoSettingsForm.AutonomyLevel.allCases, id: \.self) { level in
                let locked = RepoSettingsForm.isLightweight(config) && level.needsForge
                Button { Task { await control.select(level) } } label: {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack {
                            Text(verbatim: level.name).fontWeight(.medium)
                            Spacer()
                            if RepoSettingsForm.autonomyLevel(config) == level { Image(systemName: "checkmark") }
                        }
                        Text(verbatim: level.explanation).font(.caption).foregroundStyle(.secondary)
                        if locked { Text(L.t("automation_lightweight_unavailable")).font(.caption) }
                        if !locked && level.needsForge && RepoSettingsForm.effectiveSandbox(config) == "standard" {
                            Text(L.t("reposettings_autonomy_sandbox_halt")).font(.caption).foregroundStyle(.orange)
                        }
                    }.padding(.vertical, 4).frame(minHeight: 44)
                }
                .disabled(locked || control.busy || !control.writable)
                .accessibilityAddTraits(RepoSettingsForm.autonomyLevel(config) == level ? [.isSelected] : [])
                .accessibilityIdentifier("repo-autonomy-\(level.rawValue)")
            }
            if RepoSettingsForm.autonomyLevel(config) == nil {
                Text(L.t("reposettings_autonomy_custom_note")).font(.caption).foregroundStyle(.secondary)
            }
        } header: { Text(L.t("reposettings_section_autonomy")) }
    }
}

/// A hosted context-menu preview can load asynchronously; native menu labels cannot.
struct IOSRepoSettingsPreview: View {
    @State private var control: IOSRepoSettingsControl
    init(owner: AppModel, path: String) {
        _control = State(initialValue: IOSRepoSettingsControl(owner: owner, path: path))
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L.t("reposettings_title")).font(.headline)
            Text(verbatim: control.path).font(.caption)
            if let name = control.owner.activeProfile?.name { Text(verbatim: name).font(.caption).foregroundStyle(.secondary) }
            if let summary = control.summary { Text(verbatim: summary) }
            else if let error = control.error { Text(verbatim: error).foregroundStyle(.red) }
            else { ProgressView(L.t("common_loading")) }
            ForEach(control.hints, id: \.self) { Text(verbatim: $0).font(.caption).foregroundStyle(.orange) }
        }.padding().frame(idealWidth: 320).fixedSize(horizontal: false, vertical: true)
            .task { await control.load() }
    }
}
