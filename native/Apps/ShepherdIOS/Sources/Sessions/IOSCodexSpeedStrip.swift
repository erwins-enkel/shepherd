import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Saved intent is edited in the sheet; this strip reports only Codex's observation.
struct IOSCodexSpeedStrip: View {
    let session: Session
    var observation: Components.Schemas.CodexSpeedObservation? = nil
    var open: () -> Void = {}
    static func isVisible(_ session: Session) -> Bool { session.agentProvider == .codex && session.codexSpeed != nil }
    static func summary(_ session: Session, live: Components.Schemas.CodexSpeedObservation? = nil) -> String {
        L.t("codex_speed_effective", CodexSpeedCopy.observedLabel(CodexSpeedCopy.observation(
            launch: session.codexSpeedLaunch, stored: session.codexSpeedObserved, live: live)?.tier))
    }
    var body: some View {
        if Self.isVisible(session) {
            Button(action: open) {
                HStack(spacing: 6) {
                    Text(verbatim: Self.summary(session, live: observation)).frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: "chevron.right").accessibilityHidden(true)
                }.contentShape(Rectangle())
            }.buttonStyle(.plain).frame(minHeight: 44)
                .font(.caption).foregroundStyle(IOSTerminalStyle.muted)
                .padding(.horizontal, 12).background(IOSTerminalStyle.panel)
                .accessibilityLabel(L.t("codex_speed_session_label") + ", " + Self.summary(session, live: observation))
                .accessibilityIdentifier("session.codexSpeed")
        }
    }
}

struct IOSSessionCodexSpeed: View {
    @Environment(AppModel.self) private var app
    let session: Session
    @State private var target: IOSCodexSpeedControl?
    var body: some View {
        IOSCodexSpeedStrip(session: session, observation: app.extension(HerdSignals.self)?.activity[session.id]?.codexSpeedObserved) {
            if let store = app.store { target = IOSCodexSpeedControl(owner: app, store: store, sessionID: session.id) }
        }.sheet(item: $target) { target in
            IOSCodexSpeedSheet(target: target)
        }
    }
}
