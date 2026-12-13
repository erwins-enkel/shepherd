import SwiftUI
import ShepherdAppCore
import ShepherdKit

// #4340: the epic auto-fix model (#3453, GET /api/epic/auto-fix) in words and as the run card's
// halt section — the causes that keep the epic's children from starting unattended and the ways
// out the server offers. Ports ui/src/lib/components/epic-auto-fix.ts and EpicAutoFixChooser.

/// A fix applied from this sheet: what it set, and the server's `previous` Undo writes back.
struct IOSEpicAppliedFix: Equatable {
    let summary: String
    let undo: EpicAutoFixUndo
}

enum IOSEpicAutoFixCopy {
    struct Cause: Equatable {
        let scope: String
        /// The scope chip: REPO / EPIC / HOST / RUN.
        let scopeLabel: String
        /// The setting at fault; empty for a cause this client doesn't know.
        let what: String
        let why: String
        /// What the scope means — VoiceOver's hint, and shown under a host cause, which no setting fixes.
        let scopeHelp: String?
        var text: String { what.isEmpty ? why : what + " " + why }
    }
    struct Option: Equatable {
        let id: String
        let enabled: Bool
        let title: String
        /// Where it writes: the repo, this epic, or both.
        let place: String
        let body: String?
        /// The epic's CLI switch; nil when the option keeps the CLI.
        let change: String?
        /// Trusted's cost, shown in the warning colour.
        let risk: String?
        /// Passing checks of an enabled option, failing ones of a disabled one.
        let checks: [Check]
        let disabledWhy: String?
        let disabledHint: String?
    }
    struct Check: Equatable { let ok: Bool; let text: String }

    static func cliName(_ provider: String) -> String {
        switch provider {
        case "claude": L.t("agent_provider_claude")
        case "codex": L.t("agent_provider_codex")
        default: provider
        }
    }
    static func profileName(_ profile: Components.Schemas.SandboxProfile) -> String {
        switch profile {
        case .trusted: L.t("epic_autofix_profile_trusted")
        case .standard: L.t("epic_autofix_profile_standard")
        case .autonomous: L.t("epic_autofix_profile_autonomous")
        }
    }
    static func scopeLabel(_ scope: String) -> String {
        switch scope {
        case "repo": L.t("epic_autofix_scope_repo")
        case "epic": L.t("epic_autofix_scope_epic")
        case "host": L.t("epic_autofix_scope_host")
        case "run": L.t("epic_autofix_scope_run")
        default: scope.uppercased()
        }
    }
    static func scopeHelp(_ scope: String) -> String? {
        switch scope {
        case "repo": L.t("tooltip_autofix_scope_repo_body")
        case "epic": L.t("tooltip_autofix_scope_epic_body")
        case "host": L.t("tooltip_autofix_scope_host_body")
        default: nil
        }
    }

    static func cause(_ cause: Components.Schemas.EpicAutoBlockerCause) -> Cause {
        let scope = cause.scope.raw
        let (what, why): (String, String) = switch cause.code.raw {
        case "sandbox_interactive": (L.t("epic_autofix_cause_interactive_what"), L.t("epic_autofix_cause_interactive_why"))
        case "sandbox_provider_unconfined": (L.t("epic_autofix_cli", cliName(cause.detail)), L.t("epic_autofix_cause_provider_why"))
        case "sandbox_backend_unavailable": (L.t("epic_autofix_cause_backend_what"), L.t("epic_autofix_cause_backend_why"))
        case "sandbox_egress_unavailable": (L.t("epic_autofix_cause_egress_what"), L.t("epic_autofix_cause_egress_why"))
        default: ("", L.t("epic_autofix_cause_other"))
        }
        return Cause(scope: scope, scopeLabel: scopeLabel(scope), what: what, why: why, scopeHelp: scopeHelp(scope))
    }

    /// One way out. `repo` names the repo whose sandbox it writes.
    static func option(_ option: Components.Schemas.EpicAutoFixOption, in blockers: EpicAutoBlockers, repo: String) -> Option {
        // The CLI that runs unconfined today (Codex) — what Trusted keeps and the switch replaces.
        let cli = blockers.causes.first { $0.code.raw == "sandbox_provider_unconfined" }.map { cliName($0.detail) }
        let onlyWay = option.enabled && blockers.options.filter(\.enabled).count == 1
        let changes = option.changes, enabled = option.enabled, why = option.why?.raw
        let trusted = changes.sandboxProfile == .trusted
        var body: String?
        if enabled {
            if trusted { body = onlyWay ? L.t("epic_autofix_body_only_way") : cli.map { L.t("epic_autofix_body_keeps_cli", $0) } }
            else if changes.agentProvider != nil { body = L.t("epic_autofix_body_confined") }
            else { body = L.t("epic_autofix_body_confined") + " " + L.t("epic_autofix_body_nothing_else") }
        }
        let change = enabled ? changes.agentProvider.flatMap { to in
            cli.map { L.t("epic_autofix_changes_label") + " " + L.t("epic_autofix_change_cli", $0, cliName(to.rawValue)) } } : nil
        // The CLI check never shows as a tick: its failure is the disabled reason itself.
        let checks: [Check] = why == "cli" ? [] : option.checks.compactMap { check in
            guard enabled || !check.ok, let text = checkText(check.id.raw, ok: check.ok) else { return nil }
            return Check(ok: check.ok, text: text)
        }
        var disabledWhy: String?, disabledHint: String?
        if !enabled {
            switch why {
            case "cli": disabledWhy = L.t("epic_autofix_disabled_cli", cli ?? L.t("agent_provider_codex"))
            case "bwrap", "egress": disabledHint = L.t("epic_autofix_disabled_host")
            case "remote_https": disabledHint = L.t("epic_autofix_disabled_remote")
            default: disabledWhy = L.t("epic_autofix_disabled_other")
            }
        }
        return Option(id: option.id.raw, enabled: enabled, title: title(option), place: place(changes, repo: repo),
            body: body, change: change, risk: enabled && trusted ? L.t("epic_autofix_risk_trusted", repo) : nil,
            checks: checks, disabledWhy: disabledWhy, disabledHint: disabledHint)
    }

    private static func title(_ option: Components.Schemas.EpicAutoFixOption) -> String {
        let changes = option.changes
        if option.why?.raw == "cli", changes.agentProvider == nil { return L.t("epic_autofix_title_autonomous_only") }
        let parts = [changes.sandboxProfile.map { L.t("epic_autofix_title_sandbox", profileName($0)) },
                     changes.agentProvider.map { L.t("epic_autofix_cli", cliName($0.rawValue)) }].compactMap { $0 }
        return parts.isEmpty ? option.id.raw : parts.joined(separator: " + ")
    }
    private static func place(_ changes: Components.Schemas.EpicAutoFixOption.ChangesPayload, repo: String) -> String {
        guard changes.agentProvider != nil else { return L.t("epic_autofix_where_repo", repo) }
        return changes.sandboxProfile != nil ? L.t("epic_autofix_where_both") : L.t("epic_autofix_where_epic")
    }
    private static func checkText(_ id: String, ok: Bool) -> String? {
        switch id {
        case "bwrap": L.t(ok ? "epic_autofix_check_bwrap_ok" : "epic_autofix_check_bwrap_fail")
        case "egress": L.t(ok ? "epic_autofix_check_egress_ok" : "epic_autofix_check_egress_fail")
        case "remote_https": L.t(ok ? "epic_autofix_check_remote_ok" : "epic_autofix_check_remote_fail")
        default: nil
        }
    }

    /// The confirmation of a fix: what it sets, e.g. "Sandbox of shop: Autonomous. CLI of this epic: Claude Code."
    static func confirm(_ changes: Components.Schemas.EpicAutoFixOption.ChangesPayload, repo: String) -> String {
        [changes.sandboxProfile.map { L.t("epic_autofix_done_sandbox", repo, profileName($0)) },
         changes.agentProvider.map { L.t("epic_autofix_done_cli", cliName($0.rawValue)) }].compactMap { $0 }.joined(separator: " ")
    }

    /// The way to apply: the operator's pick while it is still offered enabled, else the server's preselection.
    static func selected(_ blockers: EpicAutoBlockers, picked: String?) -> String? {
        let enabled = blockers.options.filter(\.enabled).map(\.id.raw)
        if let picked, enabled.contains(picked) { return picked }
        return blockers.preselect.flatMap { enabled.contains($0) ? $0 : nil }
    }
}

extension Components.Schemas.EpicAutoBlockerCause.CodePayload { var raw: String { value1?.rawValue ?? value2 ?? "" } }
extension Components.Schemas.EpicAutoBlockerCause.ScopePayload { var raw: String { value1?.rawValue ?? value2 ?? "" } }
extension Components.Schemas.EpicAutoFixOption.IdPayload { var raw: String { value1?.rawValue ?? value2 ?? "" } }
extension Components.Schemas.EpicAutoFixOption.WhyPayload { var raw: String { value1?.rawValue ?? value2 ?? "" } }
extension Components.Schemas.EpicAutoFixCheck.IdPayload { var raw: String { value1?.rawValue ?? value2 ?? "" } }

/// The run card's halt section: causes with their scope, the server's ways out as one choice,
/// Apply behind a confirmation that names the effects, and Undo after a fix.
struct IOSEpicAutoFixCard: View {
    let blockers: EpicAutoBlockers?
    let repo: String
    var picked: String?
    var applied: IOSEpicAppliedFix?
    var error: String?
    var writable = true
    var busy = false
    var pick: (String) -> Void = { _ in }
    var apply: (String) -> Void = { _ in }
    var undo: () -> Void = {}
    @State private var confirming: IOSEpicAutoFixCopy.Option?

    var body: some View {
        let causes = blockers?.causes ?? []
        if !causes.isEmpty || applied != nil || error != nil {
            VStack(alignment: .leading, spacing: 10) {
                if let blockers, !causes.isEmpty { model(blockers) }
                if let applied {
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        Text(verbatim: applied.summary).foregroundStyle(SessionListStyle.green)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        if writable {
                            Button(L.t("epic_autofix_undo"), action: undo).disabled(busy)
                                .frame(minHeight: 44).accessibilityIdentifier("epic-autofix-undo")
                        }
                    }
                }
                if let error { Text(verbatim: error).foregroundStyle(SessionListStyle.red).fixedSize(horizontal: false, vertical: true) }
            }.sessionFont(label: true).padding(10)
                .overlay { Rectangle().stroke(SessionListStyle.amber.opacity(0.5), lineWidth: 1) }
                .accessibilityIdentifier("epic-autofix")
                .confirmationDialog(L.t("epic_autofix_apply"), isPresented: Binding(get: { confirming != nil },
                    set: { if !$0 { confirming = nil } }), titleVisibility: .visible, presenting: confirming) { option in
                    Button(L.t("epic_autofix_apply"), role: option.risk == nil ? nil : .destructive) { apply(option.id) }
                    Button(L.t("common_cancel"), role: .cancel) {}
                } message: { option in
                    Text(verbatim: [option.title, effects(option)].filter { !$0.isEmpty }.joined(separator: "\n\n"))
                }
        }
    }

    private func effects(_ option: IOSEpicAutoFixCopy.Option) -> String {
        guard let changes = blockers?.options.first(where: { $0.id.raw == option.id })?.changes else { return "" }
        return [IOSEpicAutoFixCopy.confirm(changes, repo: repo), option.risk].compactMap { $0 }.joined(separator: " ")
    }

    @ViewBuilder private func model(_ blockers: EpicAutoBlockers) -> some View {
        Text(verbatim: L.t("epic_autofix_head_none")).fontWeight(.semibold).foregroundStyle(SessionListStyle.amber)
            .accessibilityAddTraits(.isHeader)
        ForEach(Array(blockers.causes.map(IOSEpicAutoFixCopy.cause).enumerated()), id: \.offset) { _, cause in
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(verbatim: cause.scopeLabel).font(.caption2.weight(.semibold)).padding(.horizontal, 5).padding(.vertical, 1)
                        .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.muted, lineWidth: 1) }
                    Text(verbatim: cause.text).foregroundStyle(SessionListStyle.bright).fixedSize(horizontal: false, vertical: true)
                }
                if cause.scope == "host", let help = cause.scopeHelp {
                    Text(verbatim: help).foregroundStyle(SessionListStyle.muted).fixedSize(horizontal: false, vertical: true)
                }
            }.accessibilityElement(children: .combine)
                .accessibilityHint(cause.scope == "host" ? "" : cause.scopeHelp ?? "")
        }
        let options = blockers.options.map { IOSEpicAutoFixCopy.option($0, in: blockers, repo: repo) }
        let selected = IOSEpicAutoFixCopy.selected(blockers, picked: picked)
        if !options.isEmpty {
            Text(verbatim: L.t("epic_autofix_legend").uppercased()).tracking(0.8).foregroundStyle(SessionListStyle.muted)
                .accessibilityAddTraits(.isHeader)
            ForEach(options, id: \.id) { option in row(option, selected: option.id == selected) }
        }
        if writable, let selected, let option = options.first(where: { $0.id == selected }) {
            IOSEpicActionButton(title: L.t("epic_autofix_apply"), icon: "wrench.and.screwdriver") { confirming = option }
                .disabled(busy).accessibilityIdentifier("epic-autofix-apply")
        } else if !writable, !options.isEmpty {
            Text(verbatim: L.t("native_ios_epic_autofix_read_only")).foregroundStyle(SessionListStyle.muted)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func row(_ option: IOSEpicAutoFixCopy.Option, selected: Bool) -> some View {
        Button { pick(option.id) } label: {
            HStack(alignment: .top, spacing: 9) {
                Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                    .foregroundStyle(selected ? SessionListStyle.amber : SessionListStyle.muted).padding(.top, 2)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(verbatim: option.title).fontWeight(.medium).foregroundStyle(SessionListStyle.bright)
                        Spacer(minLength: 6)
                        Text(verbatim: option.place).foregroundStyle(SessionListStyle.muted)
                    }
                    ForEach([option.body, option.disabledWhy, option.change].compactMap { $0 }, id: \.self) {
                        Text(verbatim: $0).fixedSize(horizontal: false, vertical: true)
                    }
                    if let risk = option.risk { Text(verbatim: risk).foregroundStyle(SessionListStyle.amber).fixedSize(horizontal: false, vertical: true) }
                    ForEach(option.checks, id: \.text) { check in
                        Text(verbatim: (check.ok ? "✓ " : "✕ ") + check.text)
                            .foregroundStyle(check.ok ? SessionListStyle.green : SessionListStyle.red)
                    }
                    if let hint = option.disabledHint { Text(verbatim: hint).fixedSize(horizontal: false, vertical: true) }
                }
            }.padding(8).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
                .overlay { Rectangle().stroke(selected ? SessionListStyle.amber.opacity(0.7) : SessionListStyle.line, lineWidth: 1) }
                .opacity(option.enabled ? 1 : 0.6)
        }.buttonStyle(.plain).foregroundStyle(SessionListStyle.ink)
            .disabled(!option.enabled || !writable || busy)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("epic-autofix-option-\(option.id)")
    }
}
