import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSEpicActionButton: View {
    let title: String
    var icon: String = ""
    var tint: Color = SessionListStyle.amber
    let action: () -> Void
    var body: some View {
        Button(action: action) {
            HStack(spacing: 7) {
                if !icon.isEmpty { Image(systemName: icon) }
                Text(verbatim: title)
            }.sessionFont(label: true, weight: .medium)
                .frame(maxWidth: .infinity, minHeight: 44)
                .padding(.horizontal, 10).contentShape(Rectangle())
                .overlay { RoundedRectangle(cornerRadius: 2).stroke(tint.opacity(0.65), lineWidth: 1) }
        }.buttonStyle(.plain).foregroundStyle(tint)
    }
}

struct IOSEpicConfirmation: ViewModifier {
    let control: IOSEpicControl
    var enabled = true
    func body(content: Content) -> some View {
        content.confirmationDialog(L.t("epic_supersede_title", String(control.group.parentNumber)),
            isPresented: Binding(get: { enabled && control.leader != nil }, set: { if !$0 { control.cancelStart() } }),
            titleVisibility: .visible) {
                if let leader = control.leader {
                    Button(L.t("epic_supersede_requeue", String(leader))) { control.confirm(requeue: true) }
                    Button(L.t("epic_supersede_now"), role: .destructive) { control.confirm(requeue: false) }
                }
                Button(L.t("common_cancel"), role: .cancel) { control.cancelStart() }
            } message: {
                Text(verbatim: L.t("native_ios_epic_supersede_message", String(control.leader ?? 0)))
            }
    }
}

enum IOSEpicControlCopy {
    static func action(_ action: IOSEpicPolicy.Action) -> String {
        switch action {
        case .pause: L.t("epic_pause")
        case .resume: L.t("native_ios_epic_resume")
        case .approve: L.t("native_ios_epic_approve")
        }
    }
}

/// #4344, the web's EpicHoldLine (#3457): the drain hold this epic's run sits on — its scope chip,
/// red while it stops the run, amber while it waits on the operator — and only the way out that
/// exists for it. Writes need a writable launch; overriding the bootstrap and releasing a claim
/// ask once more first (a person may hold the label by hand; the override starts agents on an
/// unfinished foundation).
struct IOSEpicHoldLine: View {
    let hold: IOSEpicHold
    /// The sheet names the cause in full; the herd header keeps the short line.
    var detailed = false
    var writable = true
    var busy = false
    /// Ways out the host already shows elsewhere (the sheet's own Approve button).
    var hidden: Set<IOSEpicHold.Action> = []
    var perform: (IOSEpicHold.Action) -> Void = { _ in }
    /// Opens a session on this machine; nil = no session can be opened from here.
    var open: ((String) -> Void)? = nil
    @State private var confirming: IOSEpicHold.Action?

    private var tint: Color { hold.tone == .wait ? SessionListStyle.amber : SessionListStyle.red }
    private var actions: [IOSEpicHold.Action] {
        hold.actions.filter { action in
            guard !hidden.contains(action) else { return false }
            if case .openSession = action { return open != nil }
            return writable
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: hold.tone == .wait ? "clock" : "exclamationmark.octagon").foregroundStyle(tint)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(verbatim: IOSEpicHold.scopeLabel(hold.scope))
                            .padding(.horizontal, 5).padding(.vertical, 1)
                            .overlay { RoundedRectangle(cornerRadius: 2).stroke(tint.opacity(0.6), lineWidth: 1) }
                            .foregroundStyle(tint).fixedSize()
                        Text(verbatim: hold.what).foregroundStyle(SessionListStyle.bright)
                    }
                    Text(verbatim: detailed ? hold.detail : hold.text)
                        .foregroundStyle(SessionListStyle.ink).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }.accessibilityElement(children: .combine)
            if !actions.isEmpty {
                SessionWrappingLayout(spacing: 8) {
                    ForEach(actions, id: \.self) { action in
                        Button { run(action) } label: {
                            Text(verbatim: IOSEpicHold.label(action))
                                .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                        }.buttonStyle(.plain).foregroundStyle(SessionListStyle.amber).disabled(busy)
                            .accessibilityIdentifier("epic-hold-action-\(IOSEpicHold.id(action))")
                    }
                }.padding(.leading, 22)
            }
        }
        .sessionFont(label: true)
        .padding(8).frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.08))
        .overlay { RoundedRectangle(cornerRadius: 2).stroke(tint.opacity(0.45), lineWidth: 1) }
        .accessibilityIdentifier("epic-hold-\(hold.code)")
        .confirmationDialog(confirmTitle, isPresented: Binding(get: { confirming.map(actions.contains) ?? false },
                                                                 set: { if !$0 { confirming = nil } }),
                            titleVisibility: .visible) {
            if let confirming {
                Button(confirmLabel(confirming), role: .destructive) { self.confirming = nil; perform(confirming) }
            }
            Button(cancelLabel, role: .cancel) { confirming = nil }
        } message: { Text(verbatim: confirmMessage) }
    }

    private func run(_ action: IOSEpicHold.Action) {
        switch action {
        case .bootstrapOverride, .releaseClaim: confirming = action
        case .openSession(let id): open?(id)
        default: perform(action)
        }
    }
    private var confirmTitle: String {
        if case .releaseClaim(let number) = confirming { return L.t("epic_rowhold_claim_confirm", String(number)) }
        return L.t("automation_bootstrap_override")
    }
    private var confirmMessage: String {
        if case .releaseClaim(let number) = confirming { return L.t("epic_hold_epic_claim_orphaned", String(number)) }
        return L.t("automation_bootstrap_override_warn")
    }
    private var cancelLabel: String {
        if case .bootstrapOverride = confirming { return L.t("automation_bootstrap_override_cancel") }
        return L.t("common_cancel")
    }
    private func confirmLabel(_ action: IOSEpicHold.Action) -> String {
        if case .releaseClaim = action { return L.t("epic_rowhold_claim_yes") }
        return L.t("automation_bootstrap_override_confirm")
    }
}
