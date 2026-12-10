import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Repo settings › Agent secrets (#4122): machine-local, so it lives on the per-server repo form.
struct IOSRepoSecretsSection: View {
    @State private var model: IOSRepoSecretsControl
    let autonomous: Bool
    @State private var deleting: String?

    init(settings: IOSRepoSettingsControl, autonomous: Bool) {
        _model = State(initialValue: IOSRepoSecretsControl(settings: settings)); self.autonomous = autonomous
    }

    var body: some View {
        Section {
            if model.loadFailed {
                Text(L.t("automation_secrets_load_failed")).foregroundStyle(.secondary)
                Button(L.t("common_retry")) { Task { await model.load() } }.disabled(model.busy)
            }
            ForEach(model.secrets, id: \.name) { secret in row(secret) }
            if model.secrets.isEmpty && !model.loadFailed {
                Text(L.t("automation_secrets_empty")).foregroundStyle(.secondary)
            }
            addForm
            if let notice = model.notice {
                Text(verbatim: notice).font(.caption).foregroundStyle(model.noticeIsError ? .red : .secondary)
                    .accessibilityIdentifier("repo-secrets-notice")
            }
        } header: {
            Text(L.t("automation_secrets_name"))
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                Text(L.t("automation_secrets_desc"))
                Text(L.t("automation_secrets_note_apply"))
                Text(L.t("automation_secrets_note_scope"))
                if autonomous { Text(L.t("automation_secrets_egress_hint")).foregroundStyle(.orange) }
            }
        }
        .disabled(!model.writable)
        .task { await model.load() }
        .onChange(of: model.notice) { _, notice in
            if let notice { AccessibilityNotification.Announcement(notice).post() }
        }
        .confirmationDialog(L.t("automation_secrets_delete_confirm", deleting ?? ""),
                            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                            titleVisibility: .visible, presenting: deleting) { secret in
            Button(L.t("automation_secrets_delete_yes"), role: .destructive) {
                Task { await model.remove(secret) }
            }
            Button(L.t("common_cancel"), role: .cancel) {}
        }
    }

    private func row(_ secret: RepoSecret) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(verbatim: secret.name).font(.system(.body, design: .monospaced)).textSelection(.enabled)
            Text(verbatim: Self.meta(secret)).font(.caption).foregroundStyle(.secondary)
            if model.replacing == secret.name {
                SecureField(L.t("automation_secrets_value_placeholder"), text: $model.replaceValue)
                    .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.password)
                    .accessibilityLabel(L.t("automation_secrets_replace_value", secret.name))
                    .onSubmit { Task { await model.replace(secret.name) } }
                HStack {
                    Button(L.t("automation_secrets_save")) { Task { await model.replace(secret.name) } }
                    Spacer()
                    Button(L.t("common_cancel")) { model.closeReplace() }
                }.buttonStyle(.borderless).disabled(model.busy)
            } else {
                HStack {
                    Button(L.t("automation_secrets_replace")) { model.openReplace(secret.name) }
                        .accessibilityLabel(L.t("automation_secrets_replace_name", secret.name))
                    Spacer()
                    Button(L.t("automation_secrets_delete"), role: .destructive) {
                        model.closeReplace(); deleting = secret.name
                    }.accessibilityLabel(L.t("automation_secrets_delete_name", secret.name))
                }.buttonStyle(.borderless).disabled(model.busy)
            }
        }
        .padding(.vertical, 2)
        .accessibilityIdentifier("repo-secret-\(secret.name)")
    }

    private var addForm: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L.t("automation_secrets_add_label")).font(.caption).foregroundStyle(.secondary)
                .accessibilityAddTraits(.isHeader)
            TextField(L.t("automation_secrets_name_placeholder"), text: $model.name)
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.characters).autocorrectionDisabled()
                .accessibilityLabel(L.t("automation_secrets_name_label"))
                .onChange(of: model.name) { model.error = nil }
                .accessibilityIdentifier("repo-secrets-name")
            SecureField(L.t("automation_secrets_value_placeholder"), text: $model.value)
                .textInputAutocapitalization(.never).autocorrectionDisabled().textContentType(.password)
                .accessibilityLabel(L.t("automation_secrets_value_label"))
                .onChange(of: model.value) { model.error = nil }
                .accessibilityIdentifier("repo-secrets-value")
            if let error = model.error {
                Text(verbatim: error).font(.caption).foregroundStyle(.red)
            }
            Button(L.t("automation_secrets_save")) { Task { await model.add() } }
                .buttonStyle(.borderless).disabled(model.busy)
                .accessibilityIdentifier("repo-secrets-save")
        }.padding(.vertical, 2)
    }

    /// "updated 3 min ago · never injected", in the app locale.
    static func meta(_ secret: RepoSecret, now: Date = Date()) -> String {
        let formatter = RelativeDateTimeFormatter()
        formatter.unitsStyle = .short
        func ago(_ ms: Double) -> String {
            formatter.localizedString(for: min(Date(timeIntervalSince1970: ms / 1_000), now), relativeTo: now)
        }
        let injected = secret.lastInjectedAt.map { L.t("automation_secrets_injected", ago($0)) }
            ?? L.t("automation_secrets_never_injected")
        return L.t("automation_secrets_updated", ago(secret.updatedAt)) + " · " + injected
    }
}
