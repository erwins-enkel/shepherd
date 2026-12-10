import SwiftUI
import ShepherdAppCore
import ShepherdKit

struct IOSCodexSpeedSheet: View {
    @Bindable var target: IOSCodexSpeedControl
    var body: some View {
        Group {
            if let session = target.session {
                IOSCodexSpeedSessionForm(session: session, control: target.control, writable: target.writable,
                    observation: target.owner.extension(HerdSignals.self)?.activity[session.id]?.codexSpeedObserved)
            }
        }
        .task(id: optionsKey) { await target.control.load() }
        .onChange(of: target.configured) { _, value in target.control.synchronize(value) }
    }
    private var optionsKey: String { [target.session?.model ?? "", target.session?.providerSessionId ?? ""].joined(separator: "\n") }
}

struct IOSCodexSpeedSessionForm: View {
    let session: Session
    @Bindable var control: CodexSpeedControl
    let writable: Bool
    var observation: Components.Schemas.CodexSpeedObservation? = nil
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(verbatim: IOSCodexSpeedStrip.summary(session, live: observation))
                    Text(verbatim: L.t("codex_speed_at_launch") + ": " + CodexSpeedCopy.launchLabel(session.codexSpeedLaunch?.applied))
                        .font(.caption).foregroundStyle(.secondary)
                }
                Section(L.t("codex_speed_session_label")) {
                    IOSCodexSpeedFields(control: control, session: session, writable: writable, identifier: "session.codexSpeed.picker")
                }
            }.navigationTitle(L.t("codex_speed_session_label"))
        }
    }
}

/// Shared form content for the session sheet and the separate server-default section.
struct IOSCodexSpeedFields: View {
    @Bindable var control: CodexSpeedControl
    var session: Session? = nil
    let writable: Bool
    let identifier: String
    var body: some View {
        Picker(L.t(session == nil ? "codex_speed_default_label" : "codex_speed_session_label"), selection: Binding(
            get: { control.value }, set: { value in Task { await control.select(value) } })) {
            Text(verbatim: L.t("codex_speed_inherit")).tag(Components.Schemas.CodexSpeed.codex)
            if session != nil {
                Text(verbatim: L.t("codex_speed_standard")).tag(Components.Schemas.CodexSpeed.standard).disabled(!control.isEnabled(.standard))
            }
            Text(verbatim: L.t("codex_speed_fast")).tag(Components.Schemas.CodexSpeed.fast).disabled(!control.isEnabled(.fast))
        }.disabled(!writable || control.busy).accessibilityIdentifier(identifier)
            .accessibilityLabel(L.t(session == nil ? "codex_speed_default_label" : "codex_speed_session_label"))
            .onChange(of: control.failure) { _, failure in
                if let failure { AccessibilityNotification.Announcement(failure).post() }
            }
        Text(verbatim: L.t("codex_speed_cost")).font(.caption).foregroundStyle(.secondary)
        Link(L.t("codex_speed_pricing"), destination: URL(string: "https://help.openai.com/en/articles/20001275-chatgpt-work-and-codex")!)
        Link(L.t("codex_speed_api_pricing"), destination: URL(string: "https://developers.openai.com/api/docs/guides/fast-mode")!)
        if let note = control.availabilityNote { Text(verbatim: note).font(.caption).foregroundStyle(.secondary) }
        if let session {
            ForEach(CodexSpeedCopy.statusNotes(session: session, value: control.value, options: control.options), id: \.self) { note in
                Text(verbatim: note).font(.caption).foregroundStyle(IOSTerminalStyle.amber)
            }
        }
        if let failure = control.failure { Text(verbatim: failure).foregroundStyle(SessionListStyle.red) }
    }
}

struct IOSCodexSpeedDefaultSection: View {
    @State private var target: IOSCodexSpeedControl
    init(owner: AppModel, store: SessionStore) { _target = State(initialValue: IOSCodexSpeedControl(owner: owner, store: store)) }
    var body: some View {
        Section(L.t("codex_speed_default_label")) {
            IOSCodexSpeedFields(control: target.control, writable: target.writable, identifier: "compose.codexSpeedDefault")
        }.task(id: target.store.settings?.defaultCodexModel) { await target.control.load() }
            .onChange(of: target.configured) { _, value in target.control.synchronize(value) }
    }
}
