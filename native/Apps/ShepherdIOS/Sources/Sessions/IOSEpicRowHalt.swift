import SwiftUI
import ShepherdAppCore
import ShepherdKit

// #4343: the epic group row's halt line — the repo's sandbox, the epic's CLI or this host keeps
// the epic from starting on its own. Fix opens the detail's chooser (#4340) as a sheet, on the
// same control, so the row writes nothing of its own. Ports ui/…/issues-panel/EpicRowHalt.svelte.

/// The drain's sandbox, CLI or host hold on one epic.
struct IOSEpicHalt: Equatable {
    /// The drain reasons that are a sandbox halt (the web's `SANDBOX_HALT_REASONS`).
    static let reasons: Set<String> = ["sandbox_interactive", "sandbox_provider_unconfined",
        "sandbox_backend_unavailable", "sandbox_egress_unavailable"]
    let reason: String
    let detail: String

    /// Only the drain of this epic's repo holding THIS parent at a sandbox gate halts it.
    init?(_ drain: DrainStatus?, repo: String, parent: Int) {
        guard let drain, drain.repoPath == repo, drain.epicParent == parent,
              let reason = drain.reason, Self.reasons.contains(reason) else { return nil }
        self.reason = reason; detail = drain.detail ?? ""
    }
}

enum IOSEpicRowHaltCopy {
    /// One short sentence per cause, e.g. "Sandbox Standard is interactive only. Codex needs Trusted."
    static func summary(_ causes: [(code: String, detail: String)]) -> String {
        causes.map { cause in
            switch cause.code {
            case "sandbox_interactive": L.t("epic_autofix_short_interactive")
            case "sandbox_provider_unconfined": L.t("epic_autofix_short_provider", IOSEpicAutoFixCopy.cliName(cause.detail))
            case "sandbox_backend_unavailable": L.t("epic_autofix_short_backend")
            case "sandbox_egress_unavailable": L.t("epic_autofix_short_egress")
            default: L.t("epic_autofix_short_other")
            }
        }.joined(separator: " ")
    }

    /// The row's line while the epic is halted; nil once a fix cleared the model (the drain is
    /// catching up) or without a halt. Until the model answers, the drain's own hold names it.
    static func line(_ halt: IOSEpicHalt?, blockers: EpicAutoBlockers?) -> String? {
        guard let halt else { return nil }
        guard let blockers else { return summary([(halt.reason, halt.detail)]) }
        if blockers.causes.isEmpty { return nil }
        return summary(blockers.causes.map { ($0.code.raw, $0.detail) })
    }

    /// The row's button: Fix while the server offers an enabled way out, Details when the causes
    /// can only be explained (a host that misses bubblewrap); nil before the model answers.
    static func button(_ blockers: EpicAutoBlockers?) -> String? {
        guard let blockers, !blockers.causes.isEmpty else { return nil }
        return L.t(blockers.options.contains(where: \.enabled) ? "epic_row_fix" : "native_ios_epic_row_halt_details")
    }
}

/// The red halt line under the epic group's title: the lead, the short causes and the button.
struct IOSEpicRowHalt: View {
    let parent: Int
    let text: String
    let button: String?
    var open: () -> Void = {}

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 10) { message; Spacer(minLength: 0); fix }
            VStack(alignment: .leading, spacing: 6) { message; fix }
        }
        .padding(.horizontal, 8).padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SessionListStyle.red.opacity(0.12))
        .overlay { Rectangle().stroke(SessionListStyle.red.opacity(0.45), lineWidth: 1) }
        .accessibilityIdentifier("herd-epic-halt-\(parent)")
    }

    private var message: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            Image(systemName: "exclamationmark.octagon").foregroundStyle(SessionListStyle.red).accessibilityHidden(true)
            (Text(verbatim: L.t("epic_row_halt_lead")).foregroundStyle(SessionListStyle.red)
                + Text(verbatim: " " + text).foregroundStyle(SessionListStyle.bright))
                .fixedSize(horizontal: false, vertical: true)
        }.accessibilityElement(children: .combine)
    }

    @ViewBuilder private var fix: some View {
        if let button {
            Button(action: open) {
                Text(verbatim: button).padding(.horizontal, 14).frame(minHeight: 44).contentShape(Rectangle())
                    .overlay { Rectangle().stroke(SessionListStyle.amber, lineWidth: 1) }
            }.buttonStyle(.plain).foregroundStyle(SessionListStyle.amber).fixedSize()
                .accessibilityHint(Text(verbatim: L.t("epic_row_fix_title", String(parent))))
                .accessibilityIdentifier("herd-epic-halt-fix-\(parent)")
        }
    }
}

/// The phone's sheet behind the row's Fix: the detail's own halt card on the shared control —
/// the same Apply, Undo, stale-answer guard and read-only lock.
struct IOSEpicRowHaltSheet: View {
    let control: IOSEpicControl
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ScrollView {
                if control.current {
                    IOSEpicAutoFixCard(blockers: control.autoFix, repo: control.group.repoName,
                        picked: control.autoFixPick, applied: control.autoFixApplied, error: control.autoFixError,
                        writable: control.writable, busy: control.busy, pick: { control.autoFixPick = $0 },
                        apply: { id in Task { await control.applyFix(id) } }, undo: { Task { await control.undoFix() } })
                        .padding(16)
                } else {
                    Text(verbatim: L.t("native_error_offline")).sessionFont().padding()
                }
            }.background(SessionListStyle.background)
                .navigationTitle(Text(verbatim: L.t("epic_row_fix_title", String(control.group.parentNumber))))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { ToolbarItem(placement: .cancellationAction) { Button(L.t("common_close")) { dismiss() } } }
        }
        .presentationDetents([.medium, .large]).preferredColorScheme(.dark).tint(SessionListStyle.amber)
        .accessibilityIdentifier("herd-epic-halt-sheet-\(control.group.parentNumber)")
        // Opening reads the ways out again, so a fix never starts from a stale model.
        .task { await control.loadAutoFix() }
    }
}
