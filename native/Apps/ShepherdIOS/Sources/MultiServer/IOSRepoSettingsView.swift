import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSRepoSettingsView: View {
    @State var model: IOSRepoSettingsModel
    @State private var confirming = false
    @State private var resolving = false
    @State private var switchingLeader = false

    var body: some View {
        Form {
            if let project = model.project {
                Section(L.t("native_repo_machines")) {
                    ForEach(project.machines, id: \.instanceId) { machine in
                        VStack(alignment: .leading, spacing: 6) {
                            Text(verbatim: machine.name).foregroundStyle(SessionListStyle.bright)
                            Text(verbatim: model.reachability(machine))
                            if project.leitrechner?.instanceId == machine.instanceId { Text(L.t("native_repo_leader")) }
                            if let commit = machine.config?.repoConfigCommit {
                                Text(verbatim: String(commit.prefix(12)))
                            } else { Text(L.t(machine.reachable ? "native_repo_not_shared" : "native_repo_status_unavailable")) }
                        }.sessionFont(label: true).accessibilityElement(children: .combine)
                    }
                }
                if model.hasDifferences && !model.isLocalOnly {
                    Section {
                        Text(L.t("native_repo_merge_hint"))
                        Button(L.t("native_repo_merge")) { model.beginMerge(); resolving = model.merge != nil }
                            .disabled(model.busy || model.writerID == nil)
                    }
                }
                if model.draft != nil && !model.isLocalOnly {
                    Section(L.t("native_repo_every_machine")) {
                        ruleHeading("reposettings_section_review")
                        rule("native_settings_repo_criticenabled", \.criticEnabled)
                        if model.draft?.original.claudeReviewSkipsCritic != nil { claudeReviewRule }
                        rule("native_settings_repo_autoaddressenabled", \.autoAddressEnabled)
                        reviewFeedbackRules
                        ruleHeading("reposettings_section_agent")
                        rule("native_settings_repo_autopilotenabled", \.autopilotEnabled)
                        rule("native_settings_repo_plangateenabled", \.planGateEnabled)
                        textRule("automation_default_model_label", \.defaultModel)
                        Picker(L.t("automation_default_effort_label"), selection: Binding(
                            get: { model.draft?.rules.defaultEffort ?? "inherit" },
                            set: { model.draft?.rules.defaultEffort = $0 })) {
                            ForEach(RepoSettingsForm.effortOptions(provider: .codex), id: \.self) {
                                Text(verbatim: Self.effortName($0)).tag($0)
                            }
                        }.disabled(model.busy)
                        savedNote("defaultEffort")
                        ForEach(project.machines, id: \.instanceId) { machine in
                            if let defaults = machine.config?.inheritedRunDefaults {
                                Text(verbatim: L.t("native_repo_inherited", machine.name,
                                    defaults.model ?? "—", Self.effortName(defaults.effort ?? "default")))
                                    .sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
                            }
                        }
                        ruleHeading("reposettings_section_merge")
                        rule("native_settings_repo_automergeenabled", \.autoMergeEnabled)
                        rule("native_settings_repo_draftmode", \.draftMode)
                        Picker(L.t("native_settings_repo_signoffauthority"), selection: Binding(
                            get: { model.draft?.rules.signoffAuthority ?? "human" },
                            set: { model.draft?.rules.signoffAuthority = $0 })) {
                            Text(L.t("signoff_authority_human")).tag("human")
                            Text(L.t("signoff_authority_critic")).tag("critic")
                                .selectionDisabled(claudeReviewReplacesCritic)
                            Text(L.t("signoff_authority_either")).tag("either")
                        }.disabled(model.busy)
                        savedNote("signoffAuthority")
                        rule("automation_claude_ship_steward_defer_name", \.claudeShipStewardDefer)
                        DisclosureGroup(L.t("native_repo_more_rules")) {
                            rule("native_settings_repo_criticsmelllensenabled", \.criticSmellLensEnabled)
                            rule("native_settings_repo_buildqueueenabled", \.buildQueueEnabled)
                            rule("native_settings_repo_manualstepsissueenabled", \.manualStepsIssueEnabled)
                            rule("native_settings_repo_prewarmepiclandingci", \.preWarmEpicLandingCi)
                            rule("native_settings_repo_epicstacksenabled", \.epicStacksEnabled)
                            textRule("native_settings_repo_autolabel", \.autoLabel)
                        }
                    }
                    if let writerID = model.writerID { IOSRepoRolesSection(client: model.client, slug: model.slug, instanceID: writerID).id(writerID) }
                    Section(L.t("native_repo_leader")) {
                        if project.leitrechner?.reachable == false { Text(L.t("native_repo_jobs_paused")) }
                        Button(L.t("native_repo_switch_leader")) {
                            model.selectedLeader = project.leitrechner?.instanceId ?? ""
                            switchingLeader = true
                        }.disabled(model.busy)
                        rule("native_settings_repo_autodrainenabled", \.autoDrainEnabled)
                        alongsideEpicsRule
                        rule("native_settings_repo_criticallprs", \.criticAllPrs)
                    }
                }
                Section {
                    Picker(L.t("native_repo_machine"), selection: $model.machineID) {
                        ForEach(project.machines, id: \.instanceId) { Text(verbatim: $0.name).tag($0.instanceId) }
                    }
                    if let machine = model.machine, let config = machine.config {
                        IOSRepoMachineFields(config: config) { patch in Task { await model.saveMachine(patch) } }
                            .disabled(model.busy || !machine.reachable)
                    } else { Text(L.t("native_repo_machine_unavailable")) }
                } header: { Text(L.t("native_repo_this_machine")) }
                  footer: { Text(L.t("native_repo_machine_footer")) }
            } else if model.busy { ProgressView() }
            if let receipt = model.receipt, !receipt.notifications.isEmpty {
                Section {
                    ForEach(receipt.notifications, id: \.instanceId) { notice in
                        Text(verbatim: L.t(notice.ok ? "native_repo_adopted" : "native_repo_adopt_later", notice.name))
                    }
                }
            }
            if let pending = model.project?.pendingRepoConfig, model.receipt == nil, let url = URL(string: pending.url) {
                Link(L.t("native_repo_pending_pr", String(pending.number)), destination: url)
            }
            if let error = model.error, model.saveBar == .hidden { Text(verbatim: error).foregroundStyle(SessionListStyle.red) }
            Button(L.t("native_repo_reload")) { Task { await model.load() } }.disabled(model.busy)
        }
        .sessionFont().scrollContentBackground(.hidden).background(SessionListStyle.background)
        .tint(SessionListStyle.amber).navigationTitle(model.slug)
        .safeAreaInset(edge: .bottom, spacing: 0) { saveBar }
        .task { await model.load() }
        .sheet(isPresented: $confirming) { confirmation }
        .sheet(isPresented: $resolving) { IOSRepoResolutionSheet(model: model, merging: true) }
        .sheet(isPresented: $switchingLeader) { IOSRepoResolutionSheet(model: model, merging: false) }
    }

    private var reviewFeedbackRules: some View {
        Group {
            Picker(L.t("reposettings_review_feedback_name"), selection: Binding(
                get: { model.draft?.rules.reviewFeedbackMode ?? "autopilot" },
                set: { model.draft?.rules.reviewFeedbackMode = $0 })) {
                ForEach(IOSReviewFeedbackSettings.modes, id: \.self) { mode in
                    Text(verbatim: IOSReviewFeedbackSettings.modeName(mode)).tag(mode)
                }
            }
            savedNote("reviewFeedbackMode")
            Text(L.t("reposettings_review_feedback_desc")).font(.caption).foregroundStyle(.secondary)
            IOSReviewResolveToggle(isOn: model.draft?.rules.reviewFeedbackResolve ?? false) {
                model.draft?.rules.reviewFeedbackResolve = $0
            }
                .disabled(model.draft?.rules.reviewFeedbackMode == "off")
            savedNote("reviewFeedbackResolve")
            Text(L.t("reposettings_review_resolve_desc")).font(.caption).foregroundStyle(.secondary)
            Text(L.t("reposettings_review_bots_name")).font(.subheadline)
            IOSReviewFeedbackBotsEditor(bots: model.draft?.rules.reviewFeedbackBots ?? IOSReviewFeedbackSettings.presetBots,
                disabled: model.busy || model.writerID == nil || model.draft?.rules.reviewFeedbackMode == "off") { bots in
                    model.draft?.rules.reviewFeedbackBots = bots
                    return true
                }
            savedNote("reviewFeedbackBots")
        }.disabled(model.busy || model.writerID == nil)
    }

    /// #4103: optional in the contract (an older server omits it), so it can't use `rule(_:_:)`.
    private var alongsideEpicsRule: some View {
        VStack(alignment: .leading, spacing: 6) {
            Toggle(isOn: Binding(get: { model.draft?.rules.labelDrainAlongsideEpics ?? false },
                                 set: { model.draft?.rules.labelDrainAlongsideEpics = $0 })) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(L.t("automation_alongside_epics_name"))
                    Text(L.t("automation_alongside_epics_desc")).font(.footnote).foregroundStyle(.secondary)
                }
            }.accessibilityIdentifier("repo-label-drain-alongside-epics")
            DisclosureGroup(L.t("integrated_epics_how")) {
                VStack(alignment: .leading, spacing: 8) {
                    Text(L.t("automation_alongside_epics_detail_intro"))
                    detailSection("automation_alongside_epics_detail_order_title", "automation_alongside_epics_detail_order")
                    detailSection("automation_alongside_epics_detail_paused_title", "automation_alongside_epics_detail_paused")
                    detailSection("automation_alongside_epics_detail_off_title", "automation_alongside_epics_detail_off")
                }.font(.footnote).foregroundStyle(.secondary)
            }.font(.footnote)
        }.disabled(model.busy)
    }
    private func detailSection(_ title: StaticString, _ text: StaticString) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(L.t(title)).fontWeight(.semibold).accessibilityAddTraits(.isHeader)
            Text(L.t(text))
        }
    }

    private var claudeReviewReplacesCritic: Bool {
        model.draft?.rules.criticEnabled == true && model.draft?.rules.claudeReviewSkipsCritic == true
    }

    /// Claude Code Review replaces the Critic (#4188): needs the Critic, and a Draft sign-off by the
    /// Critic alone would never arrive, so the Critic-only sign-off is not offered alongside it.
    private var claudeReviewRule: some View {
        let critic = model.draft?.rules.criticEnabled == true
        let wedged = model.draft?.rules.draftMode == true && model.draft?.rules.signoffAuthority == "critic"
        return Group {
            Toggle(L.t("automation_claudereview_name"), isOn: Binding(
                get: { claudeReviewReplacesCritic },
                set: { model.draft?.rules.claudeReviewSkipsCritic = $0 }))
                .disabled(model.busy || !critic || wedged)
            Text(L.t(!critic ? "automation_claudereview_needs_critic"
                : wedged ? "automation_claudereview_needs_signoff" : "automation_claudereview_desc"))
                .font(.caption).foregroundStyle(.secondary)
        }
    }
    private func ruleHeading(_ title: StaticString) -> some View {
        Text(L.t(title)).sessionFont(label: true).foregroundStyle(SessionListStyle.amber)
            .accessibilityAddTraits(.isHeader)
    }
    private func rule(_ title: StaticString, _ key: WritableKeyPath<RepoRules, Bool>) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ruleToggle(title, key)
            savedNote(title: title)
        }
    }
    private func ruleToggle(_ title: StaticString, _ key: WritableKeyPath<RepoRules, Bool>) -> some View {
        Toggle(L.t(title), isOn: Binding(get: { model.draft?.rules[keyPath: key] ?? false },
                                        set: { value in
                                            model.draft?.rules[keyPath: key] = value
                                            if value, key == \RepoRules.autoMergeEnabled { model.draft?.rules.draftMode = false }
                                            if value, key == \RepoRules.draftMode { model.draft?.rules.autoMergeEnabled = false }
                                            // #4188: a Critic-only sign-off never promotes a draft while
                                            // Claude Code Review replaces the Critic; the server refuses it.
                                            if value, key == \RepoRules.draftMode, claudeReviewReplacesCritic,
                                               model.draft?.rules.signoffAuthority == "critic" {
                                                model.draft?.rules.signoffAuthority = "human"
                                            }
                                        }))
            .disabled(model.busy)
    }
    private func textRule(_ title: StaticString, _ key: WritableKeyPath<RepoRules, String>) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(L.t(title)).sessionFont(label: true).foregroundStyle(SessionListStyle.muted)
            TextField(L.t(title), text: Binding(get: { model.draft?.rules[keyPath: key] ?? "" },
                                              set: { model.draft?.rules[keyPath: key] = $0 }))
                .textInputAutocapitalization(.never).autocorrectionDisabled()
            savedNote(title: title)
        }.disabled(model.busy)
    }
    /// A row's title is the same catalog entry `fieldName` maps its rule key to.
    private func savedNote(title: StaticString) -> some View {
        savedNote(model.changes.first { Self.fieldName($0.id) == L.t(title) }?.id ?? "")
    }
    /// Under a changed rule: its saved value, so the draft never hides what is committed.
    @ViewBuilder private func savedNote(_ field: String) -> some View {
        if let before = model.savedValue(field) {
            Text(verbatim: L.t("automation_layers_saved_value", Self.fieldName(field), display(before, field: field)))
                .font(.footnote).foregroundStyle(SessionListStyle.amber)
                .accessibilityIdentifier("repo-rule-saved-\(field)")
        }
    }
    /// The bar that keeps pending rule edits, the one save path and the last outcome in view.
    @ViewBuilder private var saveBar: some View {
        switch model.saveBar {
        case .hidden: EmptyView()
        case .pending(let count):
            barChrome(pending: true) {
                Label {
                    Text(verbatim: L.t("automation_layers_pending_count", String(count)))
                } icon: { Circle().fill(SessionListStyle.amber).frame(width: 8, height: 8) }
                    .fontWeight(.semibold).foregroundStyle(SessionListStyle.amber)
                if model.writerID == nil {
                    Text(L.t("native_repo_no_writer")).font(.footnote).foregroundStyle(SessionListStyle.muted)
                }
                if let error = model.error {
                    Text(verbatim: error).font(.footnote).foregroundStyle(SessionListStyle.red)
                }
                HStack(spacing: 10) {
                    Button(L.t("automation_layers_review")) { confirming = true }
                        .buttonStyle(IOSPlanButtonStyle())
                        .disabled(model.busy || model.writerID == nil)
                        .accessibilityIdentifier("repo-rules-review")
                    if model.busy { ProgressView() }
                }
            }
        case .saved:
            barChrome(pending: false) {
                if let pending = model.receipt?.pendingRepoConfig {
                    Text(L.t("automation_layers_saved_pr"))
                    if let url = URL(string: pending.url) {
                        Link(L.t("native_repo_pending_pr", String(pending.number)), destination: url)
                    }
                } else {
                    Text(verbatim: L.t("automation_layers_saved", String((model.receipt?.repoConfigCommit ?? "").prefix(12))))
                }
                if model.receipt?.notifications.contains(where: { !$0.ok }) == true {
                    Text(L.t("automation_layers_notify")).font(.footnote).foregroundStyle(SessionListStyle.muted)
                }
                if let error = model.error {
                    Text(verbatim: error).font(.footnote).foregroundStyle(SessionListStyle.red)
                }
                Button(L.t("automation_layers_dismiss")) { model.receipt = nil }.buttonStyle(IOSPlanButtonStyle())
            }
        }
    }
    private func barChrome(pending: Bool, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 8) { content() }
            .sessionFont(label: true).foregroundStyle(SessionListStyle.ink).tint(SessionListStyle.amber)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 10)
            .background(SessionListStyle.panel)
            .overlay(alignment: .top) {
                Rectangle().fill(pending ? SessionListStyle.amber : SessionListStyle.brightLine).frame(height: 1)
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(L.t("automation_layers_bar_label"))
            .accessibilityIdentifier("repo-rules-bar")
    }
    private var confirmation: some View {
        NavigationStack {
            Form {
                Section(L.t("native_repo_review_changes", String(model.changes.count))) {
                    ForEach(model.changes) { change in
                        VStack(alignment: .leading) {
                            Text(verbatim: IOSRepoSettingsView.fieldName(change.id))
                            Text(verbatim: "\(display(change.before, field: change.id)) → \(display(change.after, field: change.id))")
                        }.accessibilityElement(children: .combine)
                    }
                }
                Section(L.t("native_repo_commit_message")) { Text(verbatim: "chore(shepherd): set repo rules") }
                Section {
                    Text(L.t("native_repo_commit_effect"))
                    if let writer = model.project?.machines.first(where: { $0.instanceId == model.writerID }) {
                        Text(verbatim: L.t("native_repo_writer", writer.name))
                    }
                    ForEach(model.project?.machines ?? [], id: \.instanceId) { machine in
                        Text(verbatim: L.t(machine.reachable ? "native_repo_adoption_ready" : "native_repo_adopt_later", machine.name))
                    }
                }
                if let error = model.error { Text(verbatim: error).foregroundStyle(SessionListStyle.red) }
                Button(L.t("native_repo_confirm")) {
                    Task { if await model.save() { confirming = false; await model.load() } }
                }.disabled(model.busy)
            }.sessionFont().tint(SessionListStyle.amber)
                .navigationTitle(L.t("native_repo_confirm_title"))
                .toolbar { ToolbarItem(placement: .cancellationAction) {
                    Button(L.t("common_close")) { confirming = false }.disabled(model.busy)
                } }
                .interactiveDismissDisabled(model.busy)
        }.preferredColorScheme(.dark)
    }
    private func display(_ value: String, field: String) -> String {
        if field == "leitrechner" {
            return model.project?.machines.first { $0.instanceId == value }?.name ?? L.t("native_repo_no_leader")
        }
        if field == "reviewFeedbackMode" { return IOSReviewFeedbackSettings.modeName(value) }
        if value == "1" { return L.t("native_repo_on") }
        if value == "0" { return L.t("native_repo_off") }
        return value
    }
    private static func effortName(_ value: String) -> String {
        switch value {
        case "inherit": L.t("automation_default_effort_inherit")
        case "low": L.t("effort_label_low")
        case "medium": L.t("effort_label_medium")
        case "high": L.t("effort_label_high")
        case "xhigh": L.t("effort_label_xhigh")
        case "max": L.t("effort_label_max")
        case "ultra": L.t("effort_label_ultra")
        default: L.t("effort_default")
        }
    }
    static func fieldName(_ field: String) -> String {
        switch field {
        case "reviewFeedbackMode": L.t("reposettings_review_feedback_name")
        case "reviewFeedbackBots": L.t("reposettings_review_bots_name")
        case "reviewFeedbackResolve": L.t("reposettings_review_resolve_name")
        case "leitrechner": L.t("native_repo_leader")
        case "defaultModel": L.t("automation_default_model_label")
        case "defaultEffort": L.t("automation_default_effort_label")
        case "criticEnabled": L.t("native_settings_repo_criticenabled")
        case "criticAllPrs": L.t("native_settings_repo_criticallprs")
        case "criticSmellLensEnabled": L.t("native_settings_repo_criticsmelllensenabled")
        case "claudeReviewSkipsCritic": L.t("automation_claudereview_name")
        case "autoAddressEnabled": L.t("native_settings_repo_autoaddressenabled")
        case "autopilotEnabled": L.t("native_settings_repo_autopilotenabled")
        case "planGateEnabled": L.t("native_settings_repo_plangateenabled")
        case "autoDrainEnabled": L.t("native_settings_repo_autodrainenabled")
        case "autoMergeEnabled": L.t("native_settings_repo_automergeenabled")
        case "buildQueueEnabled": L.t("native_settings_repo_buildqueueenabled")
        case "draftMode": L.t("native_settings_repo_draftmode")
        case "signoffAuthority": L.t("native_settings_repo_signoffauthority")
        case "manualStepsIssueEnabled": L.t("native_settings_repo_manualstepsissueenabled")
        case "preWarmEpicLandingCi": L.t("native_settings_repo_prewarmepiclandingci")
        case "epicStacksEnabled": L.t("native_settings_repo_epicstacksenabled")
        case "claudeShipStewardDefer": L.t("automation_claude_ship_steward_defer_name")
        case "labelDrainAlongsideEpics": L.t("automation_alongside_epics_name")
        case "autoLabel": L.t("native_settings_repo_autolabel")
        default: field
        }
    }
}

struct IOSRepoMachineFields: View {
    let config: RepoConfig
    let save: (RepoMachinePatch) -> Void
    var body: some View {
        Stepper(L.t("native_settings_repo_maxauto") + ": \(config.maxAuto)", value: Binding(
            get: { config.maxAuto }, set: { save(.init(maxAuto: $0)) }), in: 1...20)
        Stepper(L.t("native_settings_repo_usageceilingpct") + ": \(Int(config.usageCeilingPct))%", value: Binding(
            get: { config.usageCeilingPct }, set: { save(.init(usageCeilingPct: $0)) }), in: 0...100, step: 5)
        Picker(L.t("automation_sandbox_profile_label"), selection: Binding(
            get: { config.sandboxProfile }, set: { save(.init(sandboxProfile: $0)) })) {
            ForEach(RepoSettingsForm.sandboxOptions, id: \.self) { option in
                Text(verbatim: option == "inherit" ? L.t("native_repo_inherit_sandbox", config.sandboxDefaultProfile?.rawValue ?? "—") : option).tag(option)
            }
        }
        // #4025: off by default — a person may hold the claim label by hand. Needs GitHub.
        let lightweight = config.repoMode == "lightweight"
        Toggle(isOn: Binding(get: { config.epicClaimAutoRelease && !lightweight },
                             set: { save(.init(epicClaimAutoRelease: $0)) })) {
            VStack(alignment: .leading, spacing: 3) {
                Text(L.t("automation_epic_claim_release_name"))
                Text(L.t(lightweight ? "automation_lightweight_unavailable" : "automation_epic_claim_release_desc"))
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }.disabled(lightweight).accessibilityIdentifier("repo-epic-claim-auto-release")
        Toggle(L.t("native_settings_repo_sharedbrowserenabled"), isOn: Binding(
            get: { config.sharedBrowserEnabled }, set: { save(.init(sharedBrowserEnabled: $0)) }))
        Toggle(L.t("native_settings_repo_hidden"), isOn: Binding(
            get: { config.hidden }, set: { save(.init(hidden: $0)) }))
        Picker(L.t("automation_preview_open_mode_label"), selection: Binding(
            get: { config.previewOpenMode }, set: { save(.init(previewOpenMode: $0)) })) {
            Text(L.t("preview_open_mode_ask")).tag("ask")
            Text(L.t("preview_open_mode_inline")).tag("inline")
            Text(L.t("preview_open_mode_tab")).tag("tab")
        }
    }
}
