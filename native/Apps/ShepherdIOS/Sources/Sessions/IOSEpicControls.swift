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

/// #4025, the web's EpicHoldLine for `epic_claim_orphaned`: the running epic's next child carries
/// the drain's claim, but no session or PR holds it. Release asks once more first — a person may
/// hold the label by hand.
struct IOSEpicClaimHold: View {
    let number: Int
    /// The sheet names the cause in full; the herd header keeps the short line.
    var detailed = false
    var writable = true
    var busy = false
    var release: (Int) -> Void = { _ in }
    @State private var confirming = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.octagon").foregroundStyle(SessionListStyle.red)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: L.t("epic_rowhold_claim_what")).foregroundStyle(SessionListStyle.bright)
                    Text(verbatim: detailed ? L.t("epic_hold_epic_claim_orphaned", String(number))
                         : L.t("epic_rowhold_claim_text", String(number)))
                        .foregroundStyle(SessionListStyle.ink).fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 0)
            }.accessibilityElement(children: .combine)
            if writable {
                Button { confirming = true } label: {
                    Text(verbatim: L.t("epic_rowhold_claim_release"))
                        .frame(minWidth: 44, minHeight: 44).contentShape(Rectangle())
                }.buttonStyle(.plain).foregroundStyle(SessionListStyle.amber).disabled(busy)
                    .padding(.leading, 22)
                    .accessibilityIdentifier("epic-claim-release-\(number)")
            }
        }
        .sessionFont(label: true)
        .padding(8).frame(maxWidth: .infinity, alignment: .leading)
        .background(SessionListStyle.red.opacity(0.08))
        .overlay { RoundedRectangle(cornerRadius: 2).stroke(SessionListStyle.red.opacity(0.45), lineWidth: 1) }
        .accessibilityIdentifier("epic-claim-hold-\(number)")
        .confirmationDialog(L.t("epic_rowhold_claim_confirm", String(number)), isPresented: $confirming,
                            titleVisibility: .visible) {
            Button(L.t("epic_rowhold_claim_yes"), role: .destructive) { release(number) }
            Button(L.t("common_cancel"), role: .cancel) {}
        } message: { Text(verbatim: L.t("epic_hold_epic_claim_orphaned", String(number))) }
    }
}
