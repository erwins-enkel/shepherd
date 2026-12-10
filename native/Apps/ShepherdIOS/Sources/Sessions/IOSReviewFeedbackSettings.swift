import SwiftUI
import ShepherdAppCore
import ShepherdKit

/// Same defaults and normalization as ui/src/lib/list-entries.ts::checkReviewBot.
enum IOSReviewFeedbackSettings {
    static let presetBots = ["coderabbitai", "copilot-pull-request-reviewer", "copilot", "claude"]
    static let modes = ["off", "manual", "autopilot", "always"]
    enum BotError: Error {
        case empty, invalid, duplicate, full
        var copy: String {
            switch self {
            case .empty: L.t("reposettings_review_bots_err_empty")
            case .invalid: L.t("reposettings_review_bots_err_invalid")
            case .duplicate: L.t("reposettings_review_bots_err_duplicate")
            case .full: L.t("reposettings_review_bots_err_full")
            }
        }
    }
    static func checkBot(_ raw: String, _ existing: [String]) -> Result<String, BotError> {
        var login = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if login.hasSuffix("[bot]") { login = String(login.dropLast(5)) }
        if login.isEmpty { return .failure(.empty) }
        guard login.range(of: "^[a-z0-9][a-z0-9-]{0,38}$", options: .regularExpression) != nil else { return .failure(.invalid) }
        if existing.contains(login) { return .failure(.duplicate) }
        if existing.count >= 20 { return .failure(.full) }
        return .success(login)
    }
    static func isPreset(_ bots: [String]) -> Bool {
        bots.count == presetBots.count && presetBots.allSatisfy(bots.contains)
    }
    static func modeName(_ mode: String) -> String {
        switch mode {
        case "off": L.t("reposettings_review_feedback_off")
        case "manual": L.t("reposettings_review_feedback_manual")
        case "always": L.t("reposettings_review_feedback_always")
        default: L.t("reposettings_review_feedback_autopilot")
        }
    }
    /// The web's resolve explanation (tooltips/explanations.ts::reviewFeedbackResolveExplanation),
    /// shown before switching resolve on: the reply is public and posted under the GitHub account.
    static var resolveExplanation: String {
        let sections: [(StaticString, StaticString)] = [
            ("tooltip_review_resolve_what", "tooltip_review_resolve_what_body"),
            ("tooltip_review_resolve_when", "tooltip_review_resolve_when_body"),
            ("tooltip_review_resolve_cost", "tooltip_review_resolve_cost_body"),
            ("tooltip_review_resolve_resume", "tooltip_review_resolve_resume_body"),
        ]
        return ([L.t("tooltip_review_resolve_summary")] + sections.map { L.t($0.0) + ": " + L.t($0.1) })
            .joined(separator: "\n\n")
    }
}

/// Resolve toggle for both settings surfaces. Switching on asks first (#4183); switching off doesn't.
struct IOSReviewResolveToggle: View {
    let isOn: Bool
    let set: (Bool) -> Void
    @State private var confirming = false

    var body: some View {
        Toggle(L.t("reposettings_review_resolve_name"), isOn: Binding(
            get: { isOn }, set: { value in if value { confirming = true } else { set(false) } }))
            .alert(L.t("tooltip_review_resolve_title"), isPresented: $confirming) {
                Button(L.t("reposettings_review_resolve_name")) { set(true) }
                Button(L.t("common_cancel"), role: .cancel) {}
            } message: { Text(verbatim: IOSReviewFeedbackSettings.resolveExplanation) }
    }
}

/// Shared immediate-save and project-draft editor. The owner supplies write permission and
/// persistence; a failed write retains the typed bot and the server's original list.
struct IOSReviewFeedbackBotsEditor: View {
    let bots: [String]
    let disabled: Bool
    let save: ([String]) async -> Bool
    @State private var draft = ""
    @State private var error: String?
    @State private var saving = false

    var body: some View {
        Group {
            if bots.isEmpty { Text(L.t("reposettings_review_bots_empty")).font(.caption).foregroundStyle(.secondary) }
            ForEach(bots, id: \.self) { bot in
                HStack {
                    Text(verbatim: "@" + bot)
                    Spacer()
                    Button { write(bots.filter { $0 != bot }) } label: { Image(systemName: "minus.circle") }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(L.t("reposettings_review_bots_remove", bot))
                }
            }
            HStack {
                TextField(L.t("reposettings_review_bots_placeholder"), text: $draft)
                    .accessibilityLabel(L.t("reposettings_review_bots_name"))
                    .textInputAutocapitalization(.never).autocorrectionDisabled()
                    .onSubmit(add)
                Button(L.t("reposettings_review_bots_add"), action: add).buttonStyle(.borderless)
            }
            if let error { Text(verbatim: error).font(.caption).foregroundStyle(SessionListStyle.red) }
            if IOSReviewFeedbackSettings.isPreset(bots) {
                Text(L.t("reposettings_review_bots_default")).font(.caption).foregroundStyle(.secondary)
            } else {
                Button(L.t("reposettings_review_bots_reset")) { write(IOSReviewFeedbackSettings.presetBots) }
            }
        }.disabled(disabled || saving)
    }

    private func add() {
        guard !disabled, !saving else { return }
        switch IOSReviewFeedbackSettings.checkBot(draft, bots) {
        case .failure(let reason): error = reason.copy
        case .success(let bot): write(bots + [bot], clearDraft: true)
        }
    }
    private func write(_ bots: [String], clearDraft: Bool = false) {
        guard !disabled, !saving else { return }
        saving = true; error = nil
        Task {
            if await save(bots), clearDraft { draft = "" }
            saving = false
        }
    }
}
