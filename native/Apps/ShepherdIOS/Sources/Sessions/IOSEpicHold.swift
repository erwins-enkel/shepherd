import Foundation
import ShepherdKit
import ShepherdAppCore

/// #4344 (web #3457 `epic-hold.ts`): the drain hold this epic's run sits on, as one halt line at
/// the epic's herd row and in its detail — the scope it belongs to and only the explicit way out
/// that already exists for it. A reason without an action is explained, never given a default.
struct IOSEpicHold: Equatable {
    /// Where the hold sits: the repo's settings, this run (a repo limit it may lift), or this epic.
    enum Scope: Equatable { case repo, run, epic }
    /// `halt` stops the run (red); `wait` waits on the operator (amber).
    enum Tone: Equatable { case halt, wait }
    enum BaseOverride: String, Equatable { case base, predecessor }
    /// One way out — every one an existing server call, or opening the session that holds it.
    enum Action: Hashable {
        case bootstrapOverride
        case usageLift
        case baseResolve
        case baseContinue(BaseOverride)
        case openSession(String)
        case approve
        case releaseClaim(Int)
    }

    let code: String
    let scope: Scope
    let tone: Tone
    /// The thing at fault, emphasized.
    let what: String
    /// The short line the herd row shows.
    let text: String
    /// The full cause the detail sheet names.
    let detail: String
    let actions: [Action]

    /// The drain's hold for the epic `parent` runs as, or nil while the drain runs no hold on it.
    /// Another epic's hold never attaches here (the web's `drain.epicParent === issue.number`).
    init?(_ drain: DrainStatus?, parent: Int) {
        guard let drain, drain.epicParent == parent, let reason = drain.reason, !reason.isEmpty,
              // The sandbox, CLI and host gates keep their own line with Fix (#4343).
              !IOSEpicHalt.reasons.contains(reason) else { return nil }
        let detail = drain.detail ?? ""
        code = reason
        switch reason {
        case "bootstrap_incomplete":
            let missing = Self.bootstrapMissing(detail)
            scope = .repo; tone = .halt
            what = L.t("epic_rowhold_bootstrap_what")
            text = L.t("epic_rowhold_bootstrap_text", missing)
            self.detail = L.t("epic_hold_bootstrap_incomplete", missing)
            actions = [.bootstrapOverride]
        case "usage":
            scope = .run; tone = .halt
            what = L.t("epic_rowhold_usage_what")
            text = L.t("epic_rowhold_usage_text")
            self.detail = text
            actions = [.usageLift]
        case "epic_base_conflict":
            scope = .epic; tone = .halt
            what = L.t("epic_rowhold_base_what")
            text = L.t("epic_rowhold_conflict_text", detail)
            self.detail = L.t("epic_hold_epic_base_conflict", detail)
            actions = [.baseResolve, .baseContinue(.base)]
        case "epic_base_stale":
            scope = .epic; tone = .halt
            what = L.t("epic_rowhold_base_what")
            text = L.t("epic_rowhold_stale_text", detail)
            self.detail = L.t("epic_hold_epic_base_stale", detail)
            actions = [.baseContinue(.base)]
        case "epic_predecessor_unlanded":
            scope = .epic; tone = .halt
            what = L.t("epic_rowhold_predecessor_what")
            text = L.t("epic_rowhold_predecessor_text", detail)
            self.detail = L.t("epic_hold_epic_predecessor_unlanded", detail)
            actions = [.baseContinue(.predecessor)]
        case "blocked", "changes_requested", "error":
            scope = .epic; tone = .halt
            what = L.t("epic_rowhold_agent_what")
            switch reason {
            case "blocked":
                text = L.t("epic_rowhold_blocked_text", detail); self.detail = L.t("epic_hold_blocked", detail)
            case "changes_requested":
                text = L.t("epic_rowhold_changes_text", detail); self.detail = L.t("epic_hold_changes", detail)
            default:
                text = L.t("epic_rowhold_error_text", detail); self.detail = L.t("epic_hold_error", detail)
            }
            actions = Self.session(drain, desig: detail).map { [.openSession($0)] } ?? []
        case "awaiting_approval":
            scope = .epic; tone = .wait
            what = L.t("epic_rowhold_approval_what")
            text = L.t("epic_rowhold_approval_text", detail)
            self.detail = L.t("epic_hold_awaiting_approval", detail)
            actions = [.approve]
        case "epic_claim_orphaned":
            scope = .epic; tone = .halt
            what = L.t("epic_rowhold_claim_what")
            text = L.t("epic_rowhold_claim_text", detail)
            self.detail = L.t("epic_hold_epic_claim_orphaned", detail)
            actions = IOSEpicPolicy.orphanedClaim(drain, parent: parent).map { [.releaseClaim($0)] } ?? []
        default:
            // A hold this app has no action for: say so while it stops the run, offer nothing.
            guard drain.paused else { return nil }
            scope = .epic; tone = .halt
            what = L.t("native_ios_epic_hold_unknown_what")
            text = L.t("native_ios_epic_hold_unknown_text", reason)
            self.detail = text
            actions = []
        }
    }

    /// The child an orphaned claim holds, when that is the hold.
    var claim: Int? {
        actions.lazy.compactMap { if case .releaseClaim(let number) = $0 { number } else { nil } }.first
    }

    /// The live session a trouble hold names by its desig — a slot holder or a landing repair on
    /// this machine (a holder elsewhere is not opened by a local id).
    static func session(_ drain: DrainStatus, desig: String) -> String? {
        guard !desig.isEmpty, let summary = drain.runSummary else { return nil }
        return (summary.slots.holders + (summary.landingRepairs ?? []))
            .first { $0.desig == desig && $0.host == nil }?.sessionId
    }

    /// A bootstrap hold's `missing` list in words: must-have ids read as their titles, the pending
    /// placeholder as its label; phases (`P2`) and unknown ids pass through verbatim.
    static func bootstrapMissing(_ detail: String) -> String {
        detail.split(separator: ",").map(String.init).filter { !$0.isEmpty }.map { token in
            switch token {
            case "readiness_pending": L.t("readiness_gf_pending")
            case "stack_pinned": L.t("readiness_gf_stack_pinned_title")
            case "scaffold_builds": L.t("readiness_gf_scaffold_builds_title")
            case "ci_on_main": L.t("readiness_gf_ci_on_main_title")
            case "hooks_pre_push": L.t("readiness_gf_hooks_pre_push_title")
            case "dead_code_audit": L.t("readiness_g_dead_code_audit_title")
            case "forge_settings": L.t("readiness_forge_heading")
            case "prd": L.t("readiness_gf_prd_title")
            case "design_export": L.t("readiness_gf_design_export_title")
            case "foundation_decisions": L.t("readiness_gf_foundation_decisions_title")
            case "issue_templates": L.t("readiness_g_issue_templates_title")
            case "env_schema": L.t("readiness_g_env_schema_title")
            case "dependency_automation": L.t("readiness_g_dependency_automation_title")
            default: token
            }
        }.joined(separator: ", ")
    }

    static func scopeLabel(_ scope: Scope) -> String {
        switch scope {
        case .repo: L.t("epic_autofix_scope_repo")
        case .run: L.t("epic_autofix_scope_run")
        case .epic: L.t("epic_autofix_scope_epic")
        }
    }

    static func label(_ action: Action) -> String {
        switch action {
        case .bootstrapOverride: L.t("automation_bootstrap_override")
        case .usageLift: L.t("epic_rowhold_usage_lift")
        case .baseResolve: L.t("epic_rowhold_resolve")
        case .baseContinue: L.t("epic_base_continue")
        case .openSession: L.t("epic_run_open_session")
        case .approve: L.t("epic_rowhold_approve")
        case .releaseClaim: L.t("epic_rowhold_claim_release")
        }
    }

    /// Why dispatching a base-rework agent failed, as the web's toast says it.
    static func baseReworkFailed(_ error: any Error) -> String {
        if case .conflict(let code, _) = error as? ShepherdError {
            if code == "busy" { return L.t("epic_base_resolve_busy") }
            if code == "not-conflicting" { return L.t("epic_base_resolve_not_conflicting") }
        }
        return L.t("epic_base_resolve_failed")
    }

    /// An identifier fragment for UI tests.
    static func id(_ action: Action) -> String {
        switch action {
        case .bootstrapOverride: "bootstrap_override"
        case .usageLift: "usage_lift"
        case .baseResolve: "base_resolve"
        case .baseContinue(let kind): "base_continue_\(kind.rawValue)"
        case .openSession: "open_session"
        case .approve: "approve"
        case .releaseClaim: "release_claim"
        }
    }
}
